'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { createServer } = require('../server/index.cjs');

// 新版三方流程：总部 Web 招生目录（项目/课程/材料/适用网点）与六项业务内容发布（A10/A11/A15）。
const output = process.env.WEB_EVIDENCE_DIR || path.resolve(__dirname, '../../var/newflow-evidence/web');

async function verify() {
  const app = createServer({ dbPath: ':memory:', env: { NODE_ENV: 'test', ADAPTER_MODE: 'mock' } });
  const evidence = [];
  const errors = [];
  const startedAt = new Date().toISOString();
  let failure;
  const pass = (id, detail) => {
    evidence.push({ id, detail });
    console.log('PASS', id, detail);
  };
  let browser;
  try {
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + app.server.address().port;
    fs.mkdirSync(output, { recursive: true });
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    const screenshot = name => page.screenshot({ path: path.join(output, name), fullPage: true });
    const login = async actor => {
      await page.goto(url);
      await page.locator('.side, form[data-command="login"]').first().waitFor();
      if (await page.locator('[data-action="logout"]').count()) await page.locator('[data-action="logout"]').click();
      await page.locator('select[name="actor"]').selectOption(actor);
      await page.locator('form[data-command="login"] button[type="submit"]').click();
      await page.locator('.side').waitFor();
    };
    const nav = async pageName => {
      await page.locator('.nav-link[data-page="' + pageName + '"]').click();
      await page.locator('#workspace-body h1').first().waitFor();
    };

    // ---- 组块3：招生目录 ----
    await login('manager');
    await nav('catalog');
    await page.getByText('暂无招生项目').waitFor();
    await page.locator('[data-action="nf-program-create"]').click();
    await page.locator('dialog[open]').waitFor();
    await page.locator('#modalBody [name="name"]').fill('民航服务与低空经济');
    await page.locator('#modalBody [name="reason"]').fill('2026年度首批招生项目，经集团审定');
    await page.locator('#modalBody button[type="submit"]').click();
    await page.getByText('项目草稿已创建').waitFor();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await page.getByText('民航服务与低空经济').first().waitFor();
    await screenshot('01-catalog-program-draft.png');

    await page.locator('[data-action="nf-program-status"][data-status="published"]').click();
    await page.locator('dialog[open]').waitFor();
    await page.locator('#modalBody [name="reason"]').fill('项目资料齐备，发布招生');
    await page.locator('#modalBody button[type="submit"]').click();
    await page.getByText('项目状态已更新').waitFor();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await page.locator('.panel', { hasText: '招生项目' }).getByText('已发布').first().waitFor();

    await page.locator('[data-action="nf-course-create"]').click();
    await page.locator('dialog[open]').waitFor();
    await page.locator('#modalBody select[name="programId"]').selectOption({ label: '民航服务与低空经济（已发布）' });
    await page.locator('#modalBody [name="name"]').fill('无人机操控员基础课程');
    await page.locator('#modalBody [name="materialsRequired"]').fill('身份证复印件、健康承诺书');
    await page.locator('#modalBody [name="materialsOptional"]').fill('健康证明');
    await page.locator('#modalBody [name="reason"]').fill('首批课程与材料清单配置');
    await page.locator('#modalBody button[type="submit"]').click();
    await page.getByText('课程草稿已创建').waitFor();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await page.getByText('必传 2 项').first().waitFor();
    await screenshot('02-catalog-course-draft.png');
    pass('HQ4-11', 'A11：项目与课程在 Web 创建为草稿，课程配置必传2项、选传1项材料清单');

    await page.locator('[data-action="nf-course-status"][data-status="published"]').click();
    await page.locator('dialog[open]').waitFor();
    await page.getByText('适用网点（发布后学员方可报名）').waitFor();
    await page.locator('#modalBody [name="applicableOutlets"]').first().check();
    await page.locator('#modalBody [name="reason"]').fill('对示范网点开放报名');
    await page.locator('#modalBody button[type="submit"]').click();
    await page.getByText('课程已发布，适用网点已配置').waitFor();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    const coursePanel = page.locator('.panel', { hasText: '招生课程' });
    await coursePanel.getByText('示范').first().waitFor();
    await screenshot('03-catalog-course-published.png');
    pass('HQ4-12', 'A14/A15：课程发布时勾选适用网点，适用网点列显示具体网点名称');

    // ---- 课程材料清单可在 Web 修改，退回中的原单会按新清单提示 ----
    await page.locator('[data-action="nf-course-materials"]').first().click();
    await page.locator('dialog[open]').waitFor();
    await page.locator('#modalBody [name="materialsRequired"]').fill('身份证复印件、健康承诺书、学历证明');
    await page.locator('#modalBody [name="reason"]').fill('退回补件期间新增学历证明要求');
    await page.locator('#modalBody button[type="submit"]').click();
    await page.getByText('课程材料清单已更新').waitFor();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await coursePanel.getByText('必传 3 项').first().waitFor();
    await screenshot('03b-catalog-materials-updated.png');
    pass('HQ4-15', 'A15：Web 课程行提供材料清单修改入口，新增必传项即时保存');

    // ---- 组块6：六项业务内容独立发布 ----
    await nav('content');
    const slot6 = page.locator('[data-action="content-slot"][data-key="service-6"]');
    await slot6.waitFor();
    assert.match(await slot6.innerText(), /航空文化与资产运营/);
    assert.equal(await page.locator('.service-slot').count(), 6, '固定顺序六项业务栏位');
    await slot6.click();
    await page.locator('form[data-command="content.service.save"]').waitFor();
    const editor = page.locator('form[data-command="content.service.save"]');
    assert.equal(await editor.locator('[name="slot"]').inputValue(), '6');
    await editor.locator('[name="title"]').fill('航空文化与资产运营');
    await editor.locator('[name="summary"]').fill('航空文化传播、资产运营与合作交流服务。');
    await editor.locator('[name="body"]').fill('围绕航空文化推广与资产运营提供咨询服务，开展航空科普、展览与文化交流活动，并承接经授权的资产运营协作。');
    await editor.locator('[name="reason"]').fill('第6项业务审定稿发布');
    await editor.locator('select[name="published"]').selectOption('true');
    await editor.locator('button[type="submit"]').click();
    await page.getByText('已保存至后台数据库').waitFor();
    await slot6.getByText('航空文化与资产运营').waitFor();
    await slot6.getByText('已发布').waitFor();
    await screenshot('04-content-six-slots.png');

    await page.locator('[data-action="content-slot"][data-key="service-1"]').click();
    const slot1 = page.locator('[data-action="content-slot"][data-key="service-1"]');
    assert.match(await slot1.innerText(), /民航全产业链人才培养/);
    assert.match(await page.locator('#workspace-body').innerText(), /待发布/);
    pass('HQ4-13', 'A10：六项业务按确认稿固定顺序独立编辑，service-6 发布后其余栏位保持未发布');

    // ---- 收窄窗口与目录页核对 ----
    await page.setViewportSize({ width: 1024, height: 900 });
    await nav('catalog');
    await page.getByRole('heading', { name: '招生目录' }).waitFor();
    await screenshot('05-catalog-narrow.png');
    await page.setViewportSize({ width: 1440, height: 960 });
    assert.deepEqual(errors, []);
    pass('HQ4-14', '收窄窗口后招生目录与内容维护页面无脚本错误、布局可用');
  } catch (error) {
    failure = error.message;
    throw error;
  } finally {
    fs.writeFileSync(path.join(output, 'catalog-results.json'), JSON.stringify({
      status: failure ? 'failed' : 'passed', startedAt, finishedAt: new Date().toISOString(), evidence, pageErrors: errors,
      ...(failure ? { failure } : {})
    }, null, 2));
    if (browser) await browser.close();
    await new Promise(resolve => app.server.close(resolve));
    app.store.close();
  }
}

fs.mkdirSync(output, { recursive: true });
verify().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
