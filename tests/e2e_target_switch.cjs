/* 回归 E2E：修复“试按开始后切换目标”的三个场景（真实 Chromium + 真实键盘事件）。
 *
 * 场景 A：开始试按后点矩阵选另一组（F 轮进行中改选 R+E）
 *   - 本轮提示/实时面板/提交记录仍锁定原目标 F；失焦仍作废；
 *   - 预选只在结束后生效，手选的下一组不被系统建议覆盖。
 * 场景 B：漏键失败后点「再测一次相同键位」
 *   - 必须重测该结果对应的实体键组（F+D），而不是当前系统引导（R+D）。
 * 场景 C：结束本轮、等待服务回执时点矩阵选下一组
 *   - 回执到达后证据/推荐照常更新，手选的下一组仍保留。
 * 场景 D（附带）：试按中改选后失焦 —— 作废的仍是原锁定目标。
 *
 * 运行（浏览器与依赖装在 /tmp/braille-e2e、/tmp/chromelibs）：
 *   NODE_PATH=/tmp/braille-e2e/node_modules HOME=/tmp/braille-e2e/home \
 *   PLAYWRIGHT_BROWSERS_PATH=/tmp/braille-e2e/pw-browsers \
 *   PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1 \
 *   LD_LIBRARY_PATH=/tmp/chromelibs/lib/x86_64-linux-gnu:/tmp/chromelibs/usr/lib/x86_64-linux-gnu \
 *   node tests/e2e_target_switch.cjs
 */
'use strict';

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8000';
const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function textOf(page, selector) {
  return page.$eval(selector, (el) => el.textContent.replace(/\s+/g, ' ').trim());
}
async function keyCaps(page, selector = '#targetPanel .target-keys .keycap') {
  return page.$$eval(selector, (els) => els.map((e) => e.textContent.trim()));
}
async function latestTrial(page) {
  return page.evaluate(async () => (await (await fetch('/api/state')).json()).recentTrials[0]);
}
async function evidence(page) {
  return page.evaluate(async () => (await (await fetch('/api/state')).json()).analysis.counts.evidenceKeySets);
}
// 对“已经开始”的一轮执行按键并结束（用于“再测一次”自动开轮的场景）。
async function finishRound(page, keys) {
  await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
  for (const k of keys) {
    await page.keyboard.down(k);
    await sleep(60);
  }
  await sleep(120);
  for (const k of keys) {
    await page.keyboard.up(k);
    await sleep(40);
  }
  await page.click('#endBtn');
  await page.waitForFunction(() => !document.querySelector('#startBtn').disabled);
  return latestTrial(page);
}
// 完整一轮：开始 -> 依次按下/松开给定键 -> 结束；返回最新一条服务端记录。
async function runRound(page, keys) {
  await page.click('#startBtn');
  return finishRound(page, keys);
}

const DEFAULT_DOTS = [
  { primary: 'f', backup: 'r' }, { primary: 'd', backup: 'e' },
  { primary: 's', backup: 'w' }, { primary: 'j', backup: 'u' },
  { primary: 'k', backup: 'i' }, { primary: 'l', backup: 'o' },
];
const DEFAULT_GROUPS = [[0], [0, 1], [0, 1, 2]];

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

  try {
    const resetRes = await fetch(BASE + '/api/config', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dots: DEFAULT_DOTS, groups: DEFAULT_GROUPS }),
    });
    check('前置：重置服务端配置', resetRes.ok, `HTTP ${resetRes.status}`);
    await page.goto(BASE + '/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelectorAll('#dotRows .dot-row').length === 6);
    check('初始引导目标为单点组 F', JSON.stringify(await keyCaps(page)) === JSON.stringify(['F']),
      JSON.stringify(await keyCaps(page)));

    // ================= 场景 A：试按进行中点矩阵，本轮锁定原目标 =================
    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('f');
    await sleep(120);
    const liveHeld = await textOf(page, '#liveHeld');
    check('A1 进行中实时采集只认原目标 F', liveHeld.includes('F'), liveHeld);

    // 矩阵里改选摆法 #3（点1备用 R、点2备用 E）× 点组 12（gi=1）=> R + E
    await page.click('#matrixWrap button.cell-btn[data-bits="3"][data-gi="1"]');
    await sleep(150);
    const lockNotice = await textOf(page, '#targetPanel .round-lock');
    check('A2 出现“本轮已锁定”提示且仍标明原键组 F',
      lockNotice.includes('本轮已锁定') && lockNotice.includes('F'), lockNotice);
    const pendingNotice = await textOf(page, '#targetPanel .pending-target');
    check('A3 显示已预选下一轮 R + E（结束后生效）',
      pendingNotice.includes('已预选下一轮') && pendingNotice.includes('R') && pendingNotice.includes('E'),
      pendingNotice);
    const mainCaps = await keyCaps(page);
    check('A4 本轮主提示键帽仍是 F（未被矩阵切换）',
      JSON.stringify(mainCaps) === JSON.stringify(['F']), JSON.stringify(mainCaps));
    const pendingCellCls = await page.$eval(
      '#matrixWrap button.cell-btn[data-bits="3"][data-gi="1"]', (b) => b.className);
    const currentCellCls = await page.$eval(
      '#matrixWrap button.cell-btn[data-bits="0"][data-gi="0"]', (b) => b.className);
    check('A5 矩阵高亮：新选格=预选虚线、原目标格=当前实线',
      pendingCellCls.includes('cell-pending') && currentCellCls.includes('cell-current'),
      `pending=${pendingCellCls} current=${currentCellCls}`);

    // 本轮只按了 F（对原目标 F 是完整并击），结束
    await page.keyboard.up('f');
    await page.click('#endBtn');
    await page.waitForFunction(() => !document.querySelector('#startBtn').disabled);
    const trialA = await latestTrial(page);
    check('A6 记录写到原锁定目标：bits=0、点组 1、单键 F、判定 pass',
      trialA.bits === 0 && trialA.groupIndex === 0 &&
      JSON.stringify(trialA.keys) === JSON.stringify(['f']) && trialA.verdict === 'pass',
      JSON.stringify({ bits: trialA.bits, gi: trialA.groupIndex, keys: trialA.keys, verdict: trialA.verdict }));
    const capsAfterA = await keyCaps(page);
    check('A7 回执后目标切到预选的 R + E（手选不被系统建议覆盖）',
      JSON.stringify(capsAfterA) === JSON.stringify(['R', 'E']), JSON.stringify(capsAfterA));
    const noPendingBanner = await page.$$eval('#targetPanel .pending-target', (els) => els.length);
    check('A8 预选提示在生效后消失', noPendingBanner === 0, `count=${noPendingBanner}`);
    const analysisA = await page.evaluate(async () => (await (await fetch('/api/state')).json()).analysis);
    check('A9 证据照常更新（f 键集 pass，系统 next 已推进但前端保留手选）',
      analysisA.counts.evidenceKeySets === 1 && analysisA.next && analysisA.next.bits !== 3,
      JSON.stringify({ ev: analysisA.counts.evidenceKeySets, nextBits: analysisA.next && analysisA.next.bits }));

    // ================= 场景 B：漏键失败后「再测一次相同键位」=================
    // 先清空并重建一个干净的失败基线：重置 -> 对 F+D 漏键（只按 F）
    await fetch(BASE + '/api/config', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dots: DEFAULT_DOTS, groups: [[0, 1]] }),
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelectorAll('#dotRows .dot-row').length === 6);
    check('B0 重置后引导为 F + D', JSON.stringify(await keyCaps(page)) === JSON.stringify(['F', 'D']));

    const trialB1 = await runRound(page, ['f']); // 故意漏 D
    check('B1 漏键轮判 fail（F + D）',
      trialB1.verdict === 'fail' && JSON.stringify(trialB1.keys) === JSON.stringify(['f', 'd']),
      JSON.stringify({ verdict: trialB1.verdict, keys: trialB1.keys }));
    const sysCaps = await keyCaps(page);
    check('B2 系统引导已切到 R + D', JSON.stringify(sysCaps) === JSON.stringify(['R', 'D']),
      JSON.stringify(sysCaps));
    const restartLabel = await textOf(page, '#resultBanner button[data-action="restart"]');
    check('B3 结果横幅按钮标明重测的是 F + D', restartLabel.includes('F + D'), restartLabel);

    await page.click('#resultBanner button[data-action="restart"]');
    await sleep(150);
    const retestCaps = await keyCaps(page);
    check('B4 点“再测一次相同键位”后目标回到该结果对应的 F + D（而非系统引导 R + D），并自动开轮',
      JSON.stringify(retestCaps) === JSON.stringify(['F', 'D']) &&
      (await page.$eval('#endBtn', (b) => !b.disabled)),
      JSON.stringify(retestCaps));

    // “再测一次”会立即开始新一轮，这里直接对已在进行的轮次按全 F + D 并结束
    const trialB2 = await finishRound(page, ['f', 'd']);
    check('B5 复测提交的仍是 F + D 键组且判 pass',
      trialB2.bits === 0 && trialB2.groupIndex === 0 &&
      JSON.stringify(trialB2.keys) === JSON.stringify(['f', 'd']) && trialB2.verdict === 'pass',
      JSON.stringify({ bits: trialB2.bits, keys: trialB2.keys, verdict: trialB2.verdict }));

    // ================= 场景 C：等回执时点矩阵选下一组，回执后保留手选 =================
    await fetch(BASE + '/api/config', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dots: DEFAULT_DOTS, groups: [[0, 1]] }),
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelectorAll('#dotRows .dot-row').length === 6);

    // 挂起 /api/trials 响应，制造“结束本轮、等待回执”窗口
    let releaseTrials = null;
    await page.route('**/api/trials', async (route) => {
      await new Promise((res) => { releaseTrials = res; });
      await route.continue();
    });

    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('f');
    await sleep(100);
    await page.keyboard.up('f');
    await page.click('#endBtn');
    await page.waitForFunction(() => document.querySelector('#startBtn').disabled === true);
    check('C1 回执未返回时开始按钮处于提交禁用态',
      await page.$eval('#startBtn', (b) => b.disabled));
    // 提交态标签在异步 fetch 发出后出现；若先渲染则为“本轮已提交”，期间始终保留锁定横幅
    await page.waitForFunction(() =>
      document.querySelector('#targetPanel .round-lock') &&
      document.querySelector('#targetPanel .round-lock').textContent.includes('本轮已提交'));
    const submitNotice = await textOf(page, '#targetPanel .round-lock');
    check('C2 等回执时显示“本轮已提交”且仍为原键组 F + D',
      submitNotice.includes('本轮已提交') && submitNotice.includes('F') && submitNotice.includes('D'),
      submitNotice);

    // 等回执期间从矩阵选摆法 #2（点2备用 E）× 点组 12 => F + E
    await page.click('#matrixWrap button.cell-btn[data-bits="2"][data-gi="0"]');
    await sleep(150);
    const pendingC = await textOf(page, '#targetPanel .pending-target');
    check('C3 等回执时可预选下一组 F + E',
      pendingC.includes('已预选下一轮') && pendingC.includes('F') && pendingC.includes('E'), pendingC);
    const pendingCellC = await page.$eval(
      '#matrixWrap button.cell-btn[data-bits="2"][data-gi="0"]', (b) => b.className);
    check('C4 预选格在等回执期间即高亮', pendingCellC.includes('cell-pending'), pendingCellC);

    const evBefore = await evidence(page);
    releaseTrials(); // 放行回执
    await page.waitForFunction(() => document.querySelector('#startBtn').disabled === false);
    const trialC = await latestTrial(page);
    check('C5 回执到达：本轮按原锁定 F + D 记录为 fail（漏 D）',
      trialC.verdict === 'fail' && trialC.bits === 0 &&
      JSON.stringify(trialC.keys) === JSON.stringify(['f', 'd']),
      JSON.stringify({ verdict: trialC.verdict, keys: trialC.keys }));
    const capsC = await keyCaps(page);
    check('C6 回执后保留手选的下一组 F + E（未被系统建议 R + D 覆盖）',
      JSON.stringify(capsC) === JSON.stringify(['F', 'E']), JSON.stringify(capsC));
    const analysisC = await page.evaluate(async () => (await (await fetch('/api/state')).json()).analysis);
    check('C7 证据与推荐已随回执更新（df=fail，系统 next 为 R+D/bits1）',
      analysisC.counts.evidenceKeySets === evBefore + 1 &&
      analysisC.next && analysisC.next.bits === 1 &&
      JSON.stringify(analysisC.next.keys) === JSON.stringify(['r', 'd']),
      JSON.stringify({ ev: analysisC.counts.evidenceKeySets, next: analysisC.next && analysisC.next.keys }));
    await page.unroute('**/api/trials');

    // 下一轮开始即沿用手选目标，提交参数确为 F + E（bits=2）
    const trialC2 = await runRound(page, ['f', 'e']);
    check('C8 下一轮按手选 F + E 提交（bits=2）并判 pass',
      trialC2.bits === 2 && JSON.stringify(trialC2.keys) === JSON.stringify(['f', 'e']) &&
      trialC2.verdict === 'pass',
      JSON.stringify({ bits: trialC2.bits, keys: trialC2.keys, verdict: trialC2.verdict }));

    // ================= 场景 D：试按中改选后失焦，作废的是原目标 =================
    await fetch(BASE + '/api/config', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dots: DEFAULT_DOTS, groups: [[0, 1]] }),
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelectorAll('#dotRows .dot-row').length === 6);

    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('f');
    await sleep(80);
    await page.click('#matrixWrap button.cell-btn[data-bits="3"][data-gi="0"]'); // 预选 R + E
    await sleep(100);
    await page.evaluate(() => window.dispatchEvent(new FocusEvent('blur')));
    await page.waitForFunction(() => document.querySelectorAll('#resultBanner .rb-title').length > 0);
    const voidText = await textOf(page, '#resultBanner');
    check('D1 失焦仍作废，且作废横幅指向原锁定 F + D（不是预选的 R + E）',
      voidText.includes('作废') && voidText.includes('F + D') && !voidText.includes('R + E'),
      voidText.slice(0, 120));
    const trialD = await latestTrial(page);
    check('D2 作废记录 bits=0/F+D/void 且不产生证据',
      trialD.verdict === 'void' && trialD.bits === 0 &&
      JSON.stringify(trialD.keys) === JSON.stringify(['f', 'd']) && (await evidence(page)) === 0,
      JSON.stringify({ verdict: trialD.verdict, bits: trialD.bits, keys: trialD.keys }));
    const capsD = await keyCaps(page);
    check('D3 作废后预选的下一组 R + E 仍保留可直接开测',
      JSON.stringify(capsD) === JSON.stringify(['R', 'E']), JSON.stringify(capsD));

    check('浏览器无 pageerror', pageErrors.length === 0, pageErrors.join(' || ').slice(0, 300));
  } catch (err) {
    check('E2E 脚本异常', false, String(err && err.stack || err).slice(0, 500));
    try { await page.screenshot({ path: '/tmp/braille-e2e/shots/switch-99-error.png', fullPage: true }); } catch (_) {}
  } finally {
    await browser.close();
  }

  const failed = checks.filter((c) => !c.ok);
  console.log('\n================ 目标切换 E2E 汇总 ================');
  console.log(`共 ${checks.length} 项，通过 ${checks.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach((c) => console.log(` - ${c.name} :: ${c.detail}`));
    process.exit(1);
  }
  console.log('SWITCH_E2E_ALL_PASS');
  process.exit(0);
})();
