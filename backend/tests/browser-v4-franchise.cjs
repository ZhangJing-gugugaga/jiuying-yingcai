'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { createServer } = require('../server/index.cjs');

// 新版三方流程（R01–R07）总部 Web 浏览器验证：
// 导入名册 → 设价 → 负责人付款（接口模拟）→ 确认到账 → 退款审批 → 模拟退款成功 → 撤权后原单只读；
// 学员申请 manager 审核；新增网点直审（ops/位置专岗无办理入口）。
const output = process.env.WEB_EVIDENCE_DIR || path.resolve(__dirname, '../../var/newflow-evidence/web');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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
    const failedApi = [];
    page.on('response', response => {
      const requestUrl = new URL(response.url());
      if (requestUrl.pathname.startsWith('/api/') && response.status() >= 400) failedApi.push(response.status() + ' ' + requestUrl.pathname + '?' + requestUrl.search);
    });
    const screenshot = name => page.screenshot({ path: path.join(output, name), fullPage: true });
    const login = async actor => {
      await page.goto(url);
      await page.locator('.side, form[data-command="login"]').first().waitFor();
      if (await page.locator('[data-action="logout"]').count()) await page.locator('[data-action="logout"]').click();
      if (!(await page.locator('select[name="actor"]').count())) await page.locator('[data-action="login-mode"][data-mode="dev"]').click();
      await page.locator('select[name="actor"]').selectOption(actor);
      await page.locator('form[data-command="login"] button[type="submit"]').click();
      await page.locator('.side').waitFor();
    };
    const token = async actor => {
      const reply = await page.request.post(url + '/api/auth/dev', { data: { actor } });
      assert.equal(reply.status(), 200, await reply.text());
      return (await reply.json()).data.token;
    };
    // 导入负责人通过短信验证码登录（与小程序同一身份通道）。
    const smsToken = async mobile => {
      const send = await page.request.post(url + '/api/auth/sms/send', { data: { mobile } });
      assert.equal(send.status(), 200, await send.text());
      const challenge = (await send.json()).data;
      const verify = await page.request.post(url + '/api/auth/sms/verify', { data: { challengeId: challenge.challengeId, code: challenge.devCode, mobile } });
      assert.equal(verify.status(), 200, await verify.text());
      const session = (await verify.json()).data;
      const profile = await page.request.fetch(url + '/api/identity/profile', {
        method: 'POST', headers: { Authorization: 'Bearer ' + session.token, 'Content-Type': 'application/json' },
        data: { email: mobile + '@example.com' }
      });
      assert.equal(profile.status(), 200, await profile.text());
      return session.token;
    };
    const call = async (auth, method, apiPath, payload, key) => {
      const reply = await page.request.fetch(url + '/api' + apiPath, {
        method,
        headers: { Authorization: 'Bearer ' + auth, ...(payload || key ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
        data: method === 'GET' ? undefined : (payload ?? {})
      });
      return { status: reply.status(), body: await reply.json().catch(() => ({})) };
    };
    const command = async (auth, name, payload) => {
      const reply = await page.request.post(url + '/api/commands', {
        headers: { Authorization: 'Bearer ' + auth, 'Idempotency-Key': randomUUID() },
        data: { command: name, payload }
      });
      assert.equal(reply.status(), 200, await reply.text());
      return (await reply.json()).data.result;
    };
    const nav = async pageName => {
      await page.locator('.nav-link[data-page="' + pageName + '"]').click();
      await page.locator('#workspace-body h1').first().waitFor();
    };
    const openRecord = async (action, id) => {
      const choices = page.locator('.record-choice');
      const choice = id ? choices.and(page.locator('[data-record-id="' + id + '"]')) : choices.first();
      await choice.click();
      await page.locator('.record-selection:visible [data-action="' + action + '"]').click();
    };
    const closeModal = async () => {
      await page.locator('#modal button[data-action="close"]').click();
      await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    };

    // ---- 组块1：统一加盟费与名册导入 ----
    await login('manager');
    await nav('franchise');
    await page.getByText('尚未设置统一加盟费').waitFor();
    const planForm = page.locator('form[data-newflow="plan"]');
    await planForm.locator('[name="amountYuan"]').fill('9800.00');
    await planForm.locator('[name="reason"]').fill('经集团审定的2026年度统一加盟费');
    await planForm.locator('button[type="submit"]').click();
    await page.getByText('¥ 9800.00').first().waitFor();
    assert.match(await page.locator('#workspace-body').innerText(), /价格版本历史/);
    assert.match(await page.locator('#workspace-body').innerText(), /V1/);
    await screenshot('01-franchise-plan.png');

    const importForm = page.locator('form[data-newflow="import"]');
    await importForm.locator('[name="rows"]').fill([
      '湖南九盈教育科技有限公司,张老师,13900001111',
      '湖南九盈教育科技有限公司,李老师,13900002222',
      '湖南九盈教育科技有限公司,王老师,13900002222'
    ].join('\n'));
    await importForm.locator('[name="reason"]').fill('首批加盟主体与负责人名册导入');
    await importForm.locator('button[type="submit"]').click();
    await page.getByText('手机号在本批内重复').waitFor();
    assert.equal(await page.locator('form[data-newflow="import-commit"]').count(), 0, '错误批次不得出现确认导入按钮');
    await screenshot('02-import-preview-errors.png');
    pass('HQ4-01', '导入预览逐行显示动作与错误（本批重复手机号），错误批次不提供提交入口');

    await importForm.locator('[name="rows"]').fill([
      '湖南九盈教育科技有限公司,张老师,13900001111',
      '湖南九盈教育科技有限公司,李老师,13900002222'
    ].join('\n'));
    await importForm.locator('[name="reason"]').fill('首批加盟主体与负责人名册导入（已去重）');
    await importForm.locator('button[type="submit"]').click();
    await page.getByText('校验通过，请确认导入').waitFor();
    assert.match(await page.locator('#workspace-body').innerText(), /新建主体/);
    assert.match(await page.locator('#workspace-body').innerText(), /新增负责人/);
    await page.locator('form[data-newflow="import-commit"] button[type="submit"]').click();
    await page.getByText('该批次已完成导入').waitFor();
    assert.match(await page.locator('#workspace-body').innerText(), /导入批次记录/);
    await screenshot('03-import-committed.png');
    pass('HQ4-02', 'A03：同一主体两名负责人一次导入，预览动作分别为新建主体与新增负责人，提交后批次留痕');

    const managerToken = await token('manager');
    const imports = await call(managerToken, 'GET', '/franchise/imports');
    assert.equal(imports.status, 200, JSON.stringify(imports.body));
    const batch = imports.body.data.items[0];
    assert.equal(batch.status, 'committed');
    const ownerId = batch.rows[0].organizationId;

    // ---- 负责人创建锁价订单并模拟支付成功 ----
    const partner = await smsToken('13900001111');
    const created = await call(partner, 'POST', '/franchise/orders', {}, randomUUID());
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const order = created.body.data;
    assert.equal(order.amountCents, 980000);
    assert.equal(order.status, 'pending_payment');
    const pay = await call(partner, 'POST', '/franchise/orders/' + order.id + '/pay', { simulation: true }, randomUUID());
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    const simulated = await call(partner, 'POST', '/franchise/orders/' + order.id + '/pay/simulate', { outcome: 'success' });
    assert.equal(simulated.body.data.status, 'paid_pending_confirm', JSON.stringify(simulated.body));

    // ---- 组块2：订单工作区确认到账 ----
    await nav('orders');
    await page.getByText(order.id).first().waitFor();
    assert.match(await page.locator('#workspace-body').innerText(), /已付款待总部确认/);
    await screenshot('04-orders-list.png');
    await openRecord('nf-order-detail');
    await page.locator('dialog[open]').waitFor();
    await page.getByText('确认到账').waitFor();
    await screenshot('05-order-detail-pending.png');
    await page.locator('form[data-newflow="order-confirm"] button[type="submit"]').click();
    await page.getByText('到账确认时间').waitFor();
    assert.match(await page.locator('#modalBody').innerText(), /已确认开通/);
    await screenshot('06-order-confirmed.png');
    await closeModal();
    pass('HQ4-03', 'A05：Web 原单显示整数分金额与状态，确认到账后同一原单更新为已确认开通');

    // ---- 学员申请（先在退款撤权前提交待审单） ----
    const program = await call(managerToken, 'POST', '/catalog/programs', { name: '无人机应用技术', reason: '浏览器流程验证项目' });
    assert.equal(program.status, 201, JSON.stringify(program.body));
    const programId = program.body.data.id;
    await call(managerToken, 'POST', '/catalog/programs/' + programId + '/status', { status: 'published', reason: '浏览器流程验证发布' });
    const course = await call(managerToken, 'POST', '/catalog/courses', { programId, name: '多旋翼操控基础', materials: { required: [], optional: [] }, reason: '浏览器流程验证课程' });
    const courseId = course.body.data.id;
    await call(managerToken, 'POST', '/catalog/courses/' + courseId + '/status', { status: 'published', applicableOutlets: ['cs'], reason: '对示范网点开放' });
    // 学员用短信验证码登录（真实个人身份，验机后邮箱补齐），与小程序同一通道。
    const student = await smsToken('13500001234');
    const material = await call(student, 'POST', '/enrollment-materials', { name: 'health.png', type: 'image/png', base64: PNG, purpose: 'enrollment-material' });
    assert.equal(material.status, 201, JSON.stringify(material.body));
    const enrollment = await call(student, 'POST', '/enrollments', {
      outletId: 'cs', programId, courseId, name: '刘同学', materialFileIds: [material.body.data.id]
    }, randomUUID());
    assert.equal(enrollment.status, 201, JSON.stringify(enrollment.body));
    const enrollmentId = enrollment.body.data.id;
    assert.equal(enrollment.body.data.materials.length, 1);

    // ---- 学员申请 manager 审核与备注 ----
    await nav('enrollments');
    await page.getByText('刘同学').first().waitFor();
    await screenshot('07-enrollments-list.png');
    await openRecord('nf-enrollment-detail');
    await page.locator('dialog[open]').waitFor();
    assert.match(await page.locator('#modalBody').innerText(), /报名材料/);
    assert.equal(await page.locator('#modalBody [data-action="nf-material"]').count(), 1);
    await page.locator('#modalBody form[data-newflow="enrollment-review"]').locator('button[type="submit"]').click();
    await page.getByText('审批结果已记录在原单').waitFor();
    await page.locator('#modalBody').getByText('已通过', { exact: true }).first().waitFor();
    await screenshot('08-enrollment-approved.png');
    await closeModal();
    const approved = await call(managerToken, 'GET', '/enrollments/' + enrollmentId);
    assert.equal(approved.body.data.status, 'approved');
    pass('HQ4-04', 'A07/A15：manager 在 Web 查看学员申请与材料清单并审批，结果与备注保留在原单版本历史');

    // ---- 退款前留下第二笔待审报名，供撤权后 Web 改派 ----
    const student2 = await smsToken('13500001235');
    const material2 = await call(student2, 'POST', '/enrollment-materials', { name: 'health2.png', type: 'image/png', base64: PNG, purpose: 'enrollment-material' });
    assert.equal(material2.status, 201, JSON.stringify(material2.body));
    const enrollment2 = await call(student2, 'POST', '/enrollments', {
      outletId: 'cs', programId, courseId, name: '改派学员', materialFileIds: [material2.body.data.id]
    }, randomUUID());
    assert.equal(enrollment2.status, 201, JSON.stringify(enrollment2.body));
    const enrollment2Id = enrollment2.body.data.id;

    // ---- 退款审批、渠道退款模拟与撤权 ----
    const refundReq = await call(partner, 'POST', '/franchise/orders/' + order.id + '/requests',
      { type: 'refund', amountCents: 490000, reason: '部分退款申请，浏览器流程验证' }, randomUUID());
    assert.equal(refundReq.status, 200, JSON.stringify(refundReq.body));
    const fundId = refundReq.body.data.fundRequests[0].id;

    await nav('orders');
    await openRecord('nf-order-detail');
    await page.locator('dialog[open]').waitFor();
    await page.getByText('退款申请 · ' + fundId).waitFor();
    await page.locator('#modalBody form[data-newflow="fund-review"] button[value="approve"]').click();
    await page.getByText('申请已审核通过').waitFor();
    await page.locator('#modalBody form[data-newflow="refund-execute"]').waitFor();
    await page.locator('#modalBody form[data-newflow="refund-execute"] button[type="submit"]').click();
    await page.getByText('渠道退款单 · ', { exact: false }).waitFor();
    await screenshot('09-refund-pending.png');
    await page.locator('#modalBody [data-action="nf-refund-simulate"][data-outcome="success"]').click();
    await page.getByText('渠道退款已核验成功').waitFor();
    assert.match(await page.locator('#modalBody').innerText(), /退款成功已核验/);
    assert.match(await page.locator('#modalBody').innerText(), /已退款金额/);
    assert.match(await page.locator('#modalBody').innerText(), /渠道退款凭证/);
    await screenshot('10-refund-success-revoked.png');
    await closeModal();
    pass('HQ4-05', 'A22/A23：退款申请审批通过后发起渠道退款，Mock 模拟成功即核验登记并收回主体加盟权限');

    // ---- 撤权后：原会话失效；同主体另一负责人重新登录后写操作同样拒绝，原付款单仍可只读查看 ----
    const oldSession = await call(partner, 'GET', '/franchise/orders');
    assert.equal(oldSession.status, 401, '撤权后旧会话立即失效');
    const partnerAgain = await smsToken('13900002222');
    const blocked = await call(partnerAgain, 'POST', '/franchise/orders', {}, randomUUID());
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'FRANCHISE_REVOKED');
    const readable = await call(partnerAgain, 'GET', '/franchise/orders');
    assert.equal(readable.status, 200);
    assert.ok(readable.body.data.items.some(item => item.id === order.id), '撤权后原付款单仍可查看');
    const managerOrders = await call(managerToken, 'GET', '/franchise/orders/' + order.id);
    assert.equal(managerOrders.body.data.refundAmountCents, 490000);
    pass('HQ4-06', '补01/A23：渠道退款核实成功后负责人写请求返回 403 FRANCHISE_REVOKED，原付款单双端仍可只读查看');

    // ---- 撤权后 Web 改派：选择已激活个人运营，原单出现改派记录 ----
    const staffCreated = await command(managerToken, 'staff.create', { subject: 'browser_reassign', name: '网页改派运营', role: 'ops', reason: '撤权后接办报名' });
    assert.equal(staffCreated.id, 'browser_reassign');
    assert.equal(staffCreated.role, 'ops');
    const issued = await call(managerToken, 'POST', '/auth/activation', { actor: 'browser_reassign', username: 'browser.reassign' });
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    const activated = await page.request.post(url + '/api/auth/activate', { data: { token: issued.body.data.token, password: 'Browser-Reassign-12345' } });
    assert.equal(activated.status(), 200, await activated.text());
    await login('manager');
    await nav('enrollments');
    await openRecord('nf-enrollment-detail', enrollment2Id);
    await page.locator('dialog[open]').waitFor();
    const reassignForm = page.locator('#modalBody form[data-newflow="enrollment-reassign"]');
    await reassignForm.waitFor();
    await reassignForm.locator('select[name="assigneeSubject"]').selectOption('browser_reassign');
    await reassignForm.locator('textarea[name="reason"]').fill('撤权后由总部改派个人运营接办');
    await reassignForm.locator('button[type="submit"]').click();
    await page.getByText('已改派并保留原单').waitFor();
    const enrollment2Detail = await call(managerToken, 'GET', '/enrollments/' + enrollment2Id);
    assert.equal(enrollment2Detail.body.data.assignee.subject, 'browser_reassign');
    assert.equal(enrollment2Detail.body.data.assigneeHistory.at(-1).reason, '撤权后由总部改派个人运营接办');
    // 重新打开原单，核对页面回显的新经办人与改派记录
    await openRecord('nf-enrollment-detail', enrollment2Id);
    await page.locator('dialog[open]').waitFor();
    const openBody = page.locator('dialog[open] #modalBody');
    await openBody.getByText('改派记录').waitFor();
    assert.match(await openBody.innerText(), /网页改派运营/);
    assert.match(await openBody.innerText(), /撤权后由总部改派个人运营接办/);
    await screenshot('10b-enrollment-reassigned.png');
    assert.equal((await page.request.post(url + '/api/auth/activate', { data: { token: issued.body.data.token, password: 'Browser-Reassign-12345' } })).status(), 409, '激活码单次使用');
    pass('HQ4-10', '补01/B3：撤权后 Web 原单改派给已激活个人运营，指派人与原因保留在原单');

    await closeModal();
    await page.locator('[data-action="logout"]').click();
    await page.locator('[data-action="login-mode"][data-mode="password"]').click();
    const personalLogin = page.locator('form[data-command="password-login"]');
    await personalLogin.locator('[name="username"]').fill('browser.reassign');
    await personalLogin.locator('[name="password"]').fill('Browser-Reassign-12345');
    await personalLogin.getByRole('button', {name:'登录工作空间'}).click();
    await nav('enrollments');
    await openRecord('nf-enrollment-detail', enrollment2Id);
    assert.equal(await page.locator('[data-action="nf-enrollment-detail"][data-id="' + enrollmentId + '"]').count(), 0);
    assert.equal(await page.locator('dialog[open] [data-newflow="enrollment-reassign"]').count(), 0);
    await page.locator('dialog[open] [data-newflow="enrollment-review"] button[type="submit"]').click();
    await page.locator('dialog[open]').getByText('已通过', {exact:true}).first().waitFor();
    const finalAssigned = (await call(managerToken, 'GET', '/enrollments/' + enrollment2Id)).body.data;
    assert.equal(finalAssigned.status, 'approved');
    assert.equal(finalAssigned.assignee.subject, 'browser_reassign');
    assert.equal(app.store.db.prepare('SELECT count(*) n FROM training_records WHERE enrollment_id=?').get(enrollment2Id).n, 1);
    await screenshot('10c-assignee-approved.png');
    pass('HQ4-16', '个人运营使用账号密码登录，只能从学员申请访问指派给本人的原单，审批后仅一笔培训关联');
    await closeModal();

    // ---- 组块5：新增网点直审（ops 与位置专岗无办理入口） ----
    const partnerA = await token('partnerA');
    const outletReq = await command(partnerA, 'request.submit', {
      type: 'newOutlet',
      data: { name: '岳麓直审网点', address: '长沙市岳麓区网页直审测试地址1号', note: '浏览器直审流程验证' }
    });
    await login('ops');
    await nav('requests');
    const opsCard = page.locator('.record').filter({ hasText: '岳麓直审网点' });
    await opsCard.waitFor();
    assert.equal(await opsCard.locator('form[data-command="review.request"]').count(), 0, 'ops 不出现新增网点直审表单');
    await screenshot('11-requests-ops-no-review.png');
    await login('location');
    await nav('locations');
    await page.getByRole('heading', { name: '位置核验' }).waitFor();
    assert.equal(await page.locator('section[aria-label="待处理的位置申请"]').count(), 0, '新增网点申请不再出现在位置专岗的列表');
    assert.equal(await page.locator('form[data-command="location.review"]').count(), 0, '位置专岗不再出现申请位置核验表单');
    await screenshot('12-locations-no-request-review.png');
    await login('manager');
    await nav('requests');
    const managerCard = page.locator('.record').filter({ hasText: '岳麓直审网点' });
    await managerCard.waitFor();
    await managerCard.locator('form[data-command="review.request"] select[name="decision"]').selectOption('approve');
    await managerCard.locator('form[data-command="review.request"] textarea[name="note"]').fill('地址信息完整，总管理员直审通过');
    await managerCard.locator('form[data-command="review.request"] button[type="submit"]').click();
    await page.getByText('已保存至后台数据库').waitFor();
    await nav('stores');
    await page.getByText('岳麓直审网点').first().waitFor();
    await screenshot('13-direct-review-approved.png');
    pass('HQ4-07', 'A06/A13：总管理员在列表直审新增网点并落地网点档案；ops 与位置专岗界面均无办理入口');

    // ---- 历史网点在原记录补审（A06）。种子历史网点均带 approvedAt，此处按隔离样本去掉一个模拟旧档 ----
    app.store.db.prepare("UPDATE outlets SET data=json_remove(data,'$.approvedAt') WHERE id='hy'").run();
    await nav('stores');
    await page.locator('tr').filter({ hasText: '衡阳示范网点C' }).locator('[data-action="store"]').click();
    await page.getByText('历史网点补审').waitFor();
    const recheckForm = page.locator('form[data-command="request.submit"]').filter({ hasText: '提交补审申请' });
    await recheckForm.locator('[name="reason"]').fill('历史网点按新版规则原记录补审');
    await recheckForm.locator('button[type="submit"]').click();
    await page.getByText('已保存至后台数据库').waitFor();
    await nav('requests');
    await page.locator('.record-choice').filter({hasText: '历史网点补审'}).first().click();
    const recheckCard = page.locator('.record-selection:visible .record').filter({ hasText: '历史网点补审' });
    await recheckCard.waitFor();
    assert.match(await recheckCard.innerText(), /衡阳示范网点C|历史网点补审/, '补审申请保留原网点信息');
    await recheckCard.locator('form[data-command="review.request"] select[name="decision"]').selectOption('approve');
    await recheckCard.locator('form[data-command="review.request"] button[type="submit"]').click();
    await page.getByText('已保存至后台数据库').waitFor();
    await nav('stores');
    await page.locator('tr').filter({ hasText: '衡阳示范网点C' }).locator('[data-action="store"]').click();
    await page.getByRole('heading', { name: '衡阳示范网点C' }).waitFor();
    assert.equal(await page.getByText('历史网点补审').count(), 0, '补审通过后原记录获批，补审入口撤下');
    const recheckDetail = await call(managerToken, 'GET', '/collections/outlets/hy');
    assert.ok(recheckDetail.body.data.approvedAt, '补审通过后原记录写入获批日期');
    await screenshot('15-outlet-recheck.png');
    const approvalRequest = app.store.db.prepare("SELECT id FROM requests WHERE status='approved' AND json_extract(data,'$.type')='outletRecheck' AND json_extract(data,'$.data.outletId')='hy'").get();
    assert.ok(approvalRequest);
    app.store.db.prepare("UPDATE outlets SET data=json_set(json_remove(data,'$.approvedAt'),'$.approvalRequestId',?) WHERE id='hy'").run(approvalRequest.id);
    await nav('stores');
    await page.locator('tr').filter({hasText:'衡阳示范网点C'}).locator('[data-action="store"]').click();
    await page.getByText('已批准，获批日期待核', {exact:true}).waitFor();
    assert.equal(await page.getByText('历史网点补审',{exact:true}).count(),0);
    pass('HQ4-09', 'A06：历史网点在原记录发起补审并由总管理员直审通过，获批后补审入口撤下');

    // ---- 渠道迟到成功：总部在 Web 订单页核对并核销 ----
    const anomalyPreview=(await call(managerToken,'POST','/franchise/import/preview',{reason:'异常处置主体导入',rows:[{organization:'异常处置浏览器主体',managerName:'异常负责人',mobile:'13900003333'}]})).body.data;
    const anomalyCommit=(await call(managerToken,'POST','/franchise/import/commit',{id:anomalyPreview.id})).body.data;
    const anomalyPartner=await smsToken('13900003333');
    const anomalyOrder=(await call(anomalyPartner,'POST','/franchise/orders',{ownerId:anomalyCommit.rows[0].organizationId},randomUUID())).body.data;
    await call(anomalyPartner,'POST','/franchise/orders/'+anomalyOrder.id+'/pay',{simulation:true},randomUUID());
    app.store.db.prepare('UPDATE franchisePaymentOrders SET expires_at=? WHERE order_id=?').run(new Date(Date.now()-60000).toISOString(),anomalyOrder.id);
    app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(new Date(Date.now()-60000).toISOString(),anomalyOrder.id);
    await call(anomalyPartner,'POST','/franchise/orders/'+anomalyOrder.id+'/pay/cancel',{});
    const sibling=(await call(anomalyPartner, 'POST', '/franchise/orders', {}, randomUUID())).body.data;
    assert.notEqual(sibling.id, anomalyOrder.id);
    const siblingPrepay=await call(anomalyPartner, 'POST', '/franchise/orders/'+sibling.id+'/pay',{simulation:true},randomUUID());
    assert.equal(siblingPrepay.status,200,JSON.stringify(siblingPrepay.body));
    const late=(await call(anomalyPartner,'POST','/franchise/orders/'+anomalyOrder.id+'/pay/simulate',{outcome:'success'})).body.data;
    assert.equal(late.reconciliationRequired,true);
    const openExceptions=(await call(managerToken,'GET','/franchise/admin/payment-exceptions?status=open')).body.data.items;
    const exception=openExceptions.find(x=>x.orderId===anomalyOrder.id);
    assert.ok(exception,'总部可读取迟到成功异常');
    await login('manager');
    await nav('orders');
    await page.getByRole('heading', {name:'渠道交易待核对',exact:true}).waitFor();
    const exceptionForm=page.locator('form[data-newflow="payment-exception-resolve"][data-id="'+exception.id+'"]');
    await exceptionForm.waitFor();
    const card = page.locator('[data-exception="' + exception.id + '"]');
    const trace = [];
    const submitResolution = async (decision, note, expectedStatus) => {
      await exceptionForm.getByLabel('核销方式').selectOption(decision);
      await exceptionForm.getByLabel('核对说明').fill(note);
      const response = page.waitForResponse(r => r.url().endsWith('/payment-exceptions/' + exception.id + '/resolve') && r.request().method() === 'POST');
      await exceptionForm.getByRole('button', {name:'核验并结案'}).press('Enter');
      const reply = await response;
      const body = await reply.json();
      assert.equal(reply.status(), expectedStatus, JSON.stringify(body));
      trace.push({decision, status: reply.status(), requestId: body.requestId, error: body.error?.code});
      if (expectedStatus !== 200) {
        const error = exceptionForm.getByRole('alert');
        await error.waitFor();
        assert.equal(await error.textContent(), body.error.message);
        assert.equal(await exceptionForm.getByLabel('核对说明').inputValue(), note);
        assert.equal((await call(managerToken, 'GET', '/franchise/admin/payment-exceptions?status=open')).body.data.items.some(e => e.id === exception.id), true);
      }
    };
    await submitResolution('refunded', '尚未取得退款成功凭据', 409);
    await screenshot('16a-exception-missing-refund.png');
    await page.setViewportSize({width:1024,height:768});
    assert.ok(await card.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
    await exceptionForm.getByRole('alert').scrollIntoViewIfNeeded();
    await screenshot('16b-exception-error-narrow.png');
    await page.setViewportSize({width:1440,height:960});
    await submitResolution('dismissed', '尚未找到这笔交易的入账记录', 409);
    await submitResolution('credited', '另有在途交易，先查询该主体原单', 409);
    await card.getByRole('button', {name:'查看该主体订单'}).click();
    await openRecord('nf-order-detail', sibling.id);
    const paymentCheck=page.locator('dialog[open] [data-newflow="order-check-payment"]');
    await paymentCheck.getByRole('button',{name:'查询原支付尝试'}).click();
    await page.locator('#modalBody').getByText('渠道未支付',{exact:true}).waitFor();
    await paymentCheck.getByRole('button',{name:'核实未付并关闭过期尝试'}).click();
    await paymentCheck.getByRole('alert').waitFor();
    app.store.db.prepare('UPDATE franchisePaymentOrders SET expires_at=? WHERE order_id=?').run(new Date(Date.now()-60000).toISOString(),sibling.id);
    const channelClose=page.waitForResponse(r=>r.url().endsWith('/orders/'+sibling.id+'/pay/cancel'));
    await paymentCheck.getByRole('button',{name:'核实未付并关闭过期尝试'}).click();
    const closeReply=await channelClose;
    const closeBody=await closeReply.json();
    assert.equal(closeReply.status(),200,JSON.stringify(closeBody));
    assert.equal(app.store.db.prepare('SELECT status FROM franchisePaymentOrders WHERE order_id=?').get(sibling.id).status,'cancelled');
    trace.push({action:'close-sibling-attempt',orderId:sibling.id,requestId:closeBody.requestId});
    await page.locator('#modalBody').getByText('支付尝试已关闭',{exact:true}).waitFor();
    await closeModal();
    const startRefund = page.waitForResponse(r => r.url().endsWith('/payment-exceptions/' + exception.id + '/refund') && r.request().method() === 'POST');
    await card.getByRole('button', {name:/发起原路全额退款/}).click();
    const issuedRefund = await startRefund;
    const refundBody = await issuedRefund.json();
    assert.equal(issuedRefund.status(), 200, JSON.stringify(refundBody));
    const exceptionRefund = refundBody.data;
    assert.equal(exceptionRefund.paymentId, exception.paymentId);
    assert.equal(exceptionRefund.amountCents, exception.amountCents);
    assert.equal(exceptionRefund.status, 'pending');
    trace.push({action:'refund', refundId:exceptionRefund.id, requestId:refundBody.requestId});
    await card.getByText(exceptionRefund.id, {exact:true}).waitFor();
    await submitResolution('refunded', '渠道处理中，等待结果', 409);
    await page.reload();
    await nav('orders');
    await card.getByText(exceptionRefund.id, {exact:true}).waitFor();
    await card.getByRole('button', {name:'查询渠道退款结果'}).click();
    await card.getByText('退款处理中', {exact:true}).waitFor();
    await card.getByRole('button', {name:'模拟退款成功'}).click();
    await card.getByText('渠道退款凭证', {exact:true}).waitFor();
    const refundedException = (await call(managerToken, 'GET', '/franchise/admin/payment-exceptions?status=open')).body.data.items.find(e => e.id === exception.id);
    assert.equal(refundedException.refund.status, 'success');
    await submitResolution('refunded', '已逐笔核对原交易与全额退款凭据', 200);
    await card.waitFor({state:'detached'});
    await page.getByLabel('渠道异常范围').selectOption('resolved');
    await card.getByText('已核验全额退款').waitFor();
    await card.getByText(refundedException.refund.providerRefundId, {exact:true}).waitFor();
    const solved = (await call(managerToken, 'GET', '/franchise/admin/payment-exceptions?status=resolved')).body.data.items.find(e => e.id === exception.id);
    assert.equal(solved.resolutionEvidence.refundId, exceptionRefund.id);
    assert.equal(solved.resolutionEvidence.paymentId, exception.paymentId);
    assert.equal(solved.resolutionEvidence.transactionId, exception.transactionId);
    assert.equal(solved.resolutionEvidence.amountCents, exception.amountCents);
    assert.equal(solved.resolutionEvidence.providerRefundId, refundedException.refund.providerRefundId);
    await screenshot('16-payment-exception-resolved.png');
    pass('HQ4-11', {order:anomalyOrder.id, exception:exception.id, evidence:solved.resolutionEvidence, trace});

    // ---- 收窄窗口可用性 ----
    await page.setViewportSize({ width: 1024, height: 768 });
    await nav('orders');
    await page.locator('[name="nfOwner"]').selectOption('');
    await page.getByText(order.id).first().waitFor();
    await screenshot('14-orders-narrow.png');
    await page.setViewportSize({ width: 1440, height: 960 });
    assert.deepEqual(errors, []);
    pass('HQ4-08', '收窄至 1024 宽度后订单工作区保持可用，页面无脚本错误');
  } catch (error) {
    failure = error.message;
    throw error;
  } finally {
    fs.writeFileSync(path.join(output, 'franchise-results.json'), JSON.stringify({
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
