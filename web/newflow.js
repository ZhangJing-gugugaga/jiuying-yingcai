// 新版三方流程（R01–R07）总部 Web 工作区：加盟费与名册、加盟订单、招生目录、学员申请。
// 金额一律以整数分从服务端读取，页面仅在提交时把“元”换算为整数分。
const dateTime = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai'});
const formatTime = value => value && !Number.isNaN(Date.parse(value)) ? dateTime.format(new Date(value)) : (value ? String(value).slice(0, 16).replace('T', ' ') : '—');
const centsText = value => value == null ? '—' : '¥ ' + (Number(value) / 100).toFixed(2);
const yuanValue = value => {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) throw Error('请输入有效的加盟费金额');
  const cents = Math.round(amount * 100);
  if (!/^\d+$/.test(String(cents)) || cents <= 0 || cents > 1e10) throw Error('加盟费须为正整数分（最多两位小数）');
  return cents;
};
const orderStatuses = {pending_payment: '待支付', paid_pending_confirm: '已付款待总部确认', confirmed: '已确认开通', voided: '已作废', cancelled: '已取消', payment_failed: '支付失败'};
const orderTones = {pending_payment: 'warn', paid_pending_confirm: 'warn', confirmed: 'good', voided: ''};
const fundStatuses = {pending: '待审核', approved: '已通过', returned: '已退回', recorded: '退款成功已核验'};
const fundTones = {pending: 'warn', approved: 'good', returned: 'bad', recorded: 'good'};
const fundTypes = {reconcile: '款项核对', refund: '退款申请'};
const refundStatuses = {pending: '退款处理中', success: '退款成功', failed: '退款失败'};
const refundTones = {pending: 'warn', success: 'good', failed: 'bad'};
const actionNames = {create_organization: '新建主体', add_principal: '新增负责人'};
const importStatuses = {preview: '待确认导入', committed: '已导入'};
const enrollmentStatuses = {pending: '待审核', returned: '已退回', approved: '已通过', cancel_requested: '学员申请取消', cancelled: '已取消', withdrawn: '已撤回', voided: '已作废'};
const enrollmentTones = {pending: 'warn', returned: 'bad', approved: 'good', cancel_requested: 'warn', cancelled: '', withdrawn: '', voided: 'bad'};
const programStatuses = {draft: '草稿', published: '已发布', archived: '已归档'};

export function newFlowDesk({api, button, field, select, area, submit, notice, panel, pair, empty, esc, modal, heading, toast, session, dialog, refresh}) {
  const chipText = (status, names, tones) => '<span class="pill ' + (tones?.[status] || '') + '">' + esc(names[status] || status) + '</span>';
  let state = {};
  let currentOrderId = null;
  let currentEnrollmentId = null;
  const lastRefunds = new Map();
  let objectUrl = null;
  const owner = () => session();

  function reset() {
    state = {};
    currentOrderId = null;
    currentEnrollmentId = null;
    lastRefunds.clear();
    releaseUrl();
  }
  function releaseUrl() {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  const handles = page => ['franchise', 'orders', 'catalog', 'enrollments'].includes(page);
  const detailOpen = () => dialog()?.open;
  const stillOwner = start => owner() === start;

  // ---------- 加载 ----------
  async function load(page, isCurrent) {
    const start = owner();
    if (page === 'franchise') {
      const [plan, imports, accounts, outlets] = await Promise.all([api('/franchise/plan'), api('/franchise/imports'), api('/franchise/accounts'), api('/collections/outlets?limit=200&includeStatusCounts=true')]);
      if (!isCurrent() || !stillOwner(start)) return;
      state = {...state, franchise: {plan, imports: imports.items || [], preview: state.franchise?.preview || null,
        accounts: accounts.items || [], outlets: (state.outlets?.items || outlets.items || [])}};
    } else if (page === 'orders') {
      const filters = state.orders?.filters || {status: '', owner: '', q: ''};
      const query = new URLSearchParams();
      if (filters.status) query.set('status', filters.status);
      if (filters.owner) query.set('owner', filters.owner);
      if (filters.q) query.set('q', filters.q);
      const [orders, organizations, exceptions] = await Promise.all([
        api('/franchise/orders?' + query.toString()),
        api('/collections/organizations?limit=200'),
        api('/franchise/admin/payment-exceptions?status=' + (filters.exceptionStatus === 'resolved' ? 'resolved' : 'open')),
      ]);
      if (!isCurrent() || !stillOwner(start)) return;
      state = {...state, orders: {...state.orders, filters, items: orders.items || [], organizations: organizations.items || [], exceptions: exceptions.items || []}};
    } else if (page === 'catalog') {
      const [catalog, outlets] = await Promise.all([api('/catalog'), api('/collections/outlets?limit=200')]);
      if (!isCurrent() || !stillOwner(start)) return;
      state = {...state, catalog: {...state.catalog, data: catalog, outlets: outlets.items || []}};
    } else if (page === 'enrollments') {
      const filters = state.enrollments?.filters || {status: '', outlet: ''};
      if ((start.role || start.actor) === 'ops') {
        const queue = await api('/enrollments');
        if (!isCurrent() || !stillOwner(start)) return;
        const assigned = queue.scope === 'assignee' ? queue.items : [];
        const outlets = [...new Map(assigned.map(e => [e.outletId, {id: e.outletId, name: e.outletName}])).values()];
        const items = assigned.filter(e => (!filters.status || e.status === filters.status) && (!filters.outlet || e.outletId === filters.outlet));
        state = {...state, enrollments: {filters, items, outlets, assignees: [], scope: 'assignee'}};
        return;
      }
      const query = new URLSearchParams();
      if (filters.status) query.set('status', filters.status);
      if (filters.outlet) query.set('outlet', filters.outlet);
      const [items, outlets, staff, accounts] = await Promise.all([
        api('/enrollments?' + query.toString()),
        api('/collections/outlets?limit=200'),
        api('/collections/staffAccounts?limit=200&status=active'),
        api('/franchise/accounts'),
      ]);
      if (!isCurrent() || !stillOwner(start)) return;
      const assignees = [
        ...(staff.items || []).filter(x => x.role === 'ops' && x.status === 'active').map(x => ({value: x.id, label: x.name || x.id, role: '运营'})),
        ...(accounts.items || []).filter(x => x.status === 'active').map(x => ({value: x.subject, label: (x.managerName || x.id) + ' · ' + (x.organization || ''), role: '负责人'})),
      ];
      state = {...state, enrollments: {...state.enrollments, filters, items: items.items || [], outlets: outlets.items || [], assignees}};
    }
  }

  async function filter(input) {
    const key = input.dataset.nfFilter;
    const page = owner() && document.querySelector('[data-nf-page]')?.dataset.nfPage;
    const store = state[page === 'orders' ? 'orders' : 'enrollments'];
    if (!store) return;
    store.filters = {...store.filters, [key]: input.value};
    await refresh();
  }

  // ---------- 加盟费与名册 ----------
  function renderFranchise() {
    const s = state.franchise || {plan: {}, imports: [], preview: null};
    const plan = s.plan?.plan || null;
    const versions = s.plan?.versions || [];
    const current = plan
      ? panel('当前统一加盟费', pair('金额', centsText(plan.amountCents)) + pair('价格版本', 'V' + plan.version)
        + pair('币种', plan.currency === 'CNY' ? '人民币' : plan.currency) + pair('生效时间', formatTime(plan.effectiveAt)))
      : panel('当前统一加盟费', empty('尚未设置统一加盟费。设置后加盟负责人才能创建订单。'));
    const planForm = panel('设置统一加盟费',
      notice('金额按整数分保存，输入人民币元、最多两位小数。调价只影响之后创建的新订单：已创建订单在锁价有效期内按原价支付。', true)
      + `<form data-newflow="plan">${field('amountYuan', '加盟费金额（人民币元）', '', 'number', 'required min="0.01" step="0.01" max="100000000"')}${area('reason', '调价依据（必填）', '', 'required minlength="2" maxlength="500"')}${submit('保存新价格版本')}</form>`);
    const versionsPanel = panel('价格版本历史', versions.map(v => `<div class="record"><div class="record-top"><h3>V${esc(v.version)} · ${esc(centsText(v.amountCents))}</h3><small>${esc(formatTime(v.createdAt))}</small></div>${pair('调价依据', v.reason)}${pair('操作人', v.createdBy)}</div>`).join('') || empty('暂无历史价格版本。'));
    const importForm = panel('导入加盟主体与负责人',
      notice('每行一条：加盟主体名称,负责人姓名,手机号。同一批内重复手机号、已绑定账号的手机号会逐行校验失败；已存在同名主体时登记为新增负责人。', true)
      + `<form data-newflow="import">${area('rows', '名册数据（每行一条，逗号分隔）', '', 'required maxlength="200000" placeholder="湖南九盈教育科技有限公司,张老师,13900001111"')}${area('reason', '导入依据（必填）', '', 'required minlength="2" maxlength="500"')}${submit('预览并逐行校验')}</form>`);
    const preview = s.preview;
    const previewPanel = preview ? panel('导入预览 · ' + esc(preview.id),
      pair('批次编号', preview.id) + pair('名册状态', importStatuses[preview.status] || preview.status)
      + pair('有效行数', preview.validCount) + pair('错误行数', preview.errorCount) + pair('导入依据', preview.reason)
      + importRows(preview)
      + (preview.status === 'preview' && preview.errorCount === 0
        ? `<form data-newflow="import-commit" data-id="${esc(preview.id)}">${notice('确认后一次性创建主体档案与负责人账号。已开通主体沿用原账号状态，未开通主体登记为待开通。', true)}${submit('确认导入')}</form>`
        : preview.status === 'preview' ? notice('存在校验错误，请修正名册后重新预览；错误行不会写入。', true) : notice('该批次已完成导入。', true))) : '';
    const history = (s.imports || []).map(batch => `<div class="record"><div class="record-top"><h3>${esc(batch.id)}</h3>${chipText(batch.status, importStatuses, {preview: 'warn', committed: 'good'})}</div>
      ${pair('导入依据', batch.reason)}${pair('有效 / 错误行', batch.validCount + ' / ' + batch.errorCount)}${pair('创建账号数', (batch.createdIds || []).length)}${pair('批次时间', formatTime(batch.createdAt))}</div>`).join('');
    const accounts = s.accounts || [];
    const outlets = s.outlets || [];
    const scopePanel = panel('负责人网点授权',
      notice('同主体多负责人默认共享主体全部网点。如按个人分管网点，可在此勾选该负责人的授权网点：列表、原单、附件和审批都只按本人获授权范围校验。', true)
      + (accounts.length ? accounts.map(account => {
        const selected = new Set(Array.isArray(account.outletScope) ? account.outletScope : outlets.filter(o => o.owner === account.ownerId).map(o => o.id));
        const boxes = outlets.filter(o => o.owner === account.ownerId).map(o => `<label class="checkbox"><input type="checkbox" name="outlets" value="${esc(o.id)}" ${selected.has(o.id) ? 'checked' : ''}> ${esc(o.name)}（${esc(o.id)}）</label>`).join('');
        return `<form data-newflow="account-outlets" data-id="${esc(account.id)}"><div class="record"><div class="record-top"><h3>${esc(account.managerName || account.id)} · ${esc(account.organization || account.ownerId)}</h3><small>${esc(account.status === 'pending' ? '待开通' : '已开通')}</small></div>${pair('手机号', account.mobile || '—')}${pair('个人主体', account.subject)}<div class="checks">${boxes || empty('该主体暂无网点。')}</div>${area('reason', '授权依据（必填）', '', 'required minlength="2" maxlength="500"')}${submit('保存本人网点授权')}</div></form>`;
      }).join('') : empty('暂无负责人账号，请先导入名册。')));
    return heading('加盟费与名册', '设置统一加盟费，导入加盟主体与负责人名册，按个人维护网点授权。')
      + `<div data-nf-page="franchise"></div>` + current + planForm + versionsPanel + importForm + previewPanel + scopePanel + panel('导入批次记录', history || empty('暂无导入记录。'));
  }
  function importRows(preview) {
    return `<div class="table-wrap"><table><thead><tr><th>行号</th><th>加盟主体</th><th>负责人</th><th>手机号</th><th>处理动作</th><th>校验结果</th></tr></thead><tbody>${
      preview.rows.map(row => `<tr><td>${esc(row.row)}</td><td>${esc(row.organization || '—')}</td><td>${esc(row.managerName || '—')}</td><td>${esc(row.mobile || '—')}</td>
      <td>${row.action ? esc(actionNames[row.action] || row.action) : '—'}${row.accountStatus ? `<small>${row.accountStatus === 'pending' ? '账号待开通' : '沿用已开通账号'}</small>` : ''}</td>
      <td>${row.errors?.length ? `<span class="pill bad">${esc(row.errors.join('；'))}</span>` : '<span class="pill">校验通过</span>'}</td></tr>`).join('')}</tbody></table></div>`;
  }

  // ---------- 加盟订单 ----------
  function exceptionRefundMarkup(item) {
    const refund = item.refund;
    const legacyRefund = item.adapterMode === 'real' && String(item.resolutionEvidence?.legacyResolution || '').startsWith('refunded:');
    const request = legacyRefund ? field('refundId', '历史商户退款单号', '', 'text', 'required maxlength="64"') + submit('向渠道核验这笔历史退款')
      : submit(refund?.canRetrySubmission ? '用原退款单号重试' : '发起原路全额退款 ' + centsText(item.amountCents));
    const startRefund = `<form data-newflow="exception-refund" data-id="${esc(item.id)}">${request}</form>`;
    if (!refund) return startRefund;
    const controls = refund.status === 'success' ? '' : `<div class="actions">${button('查询渠道退款结果', 'nf-refund-query', {refund: refund.id, exception: item.id})}
      ${refund.adapterMode === 'mock' && refund.status === 'pending' ? button('模拟退款成功', 'nf-refund-simulate', {refund: refund.id, exception: item.id, outcome: 'success'}) + button('模拟退款失败', 'nf-refund-simulate', {refund: refund.id, exception: item.id, outcome: 'failed'}) : ''}</div>`;
    return pair('原路退款单', refund.id) + pair('退款状态', refundStatuses[refund.status] || refund.status)
      + pair('退款金额', centsText(refund.amountCents)) + (refund.providerRefundId ? pair('渠道退款凭证', refund.providerRefundId) : '') + controls
      + (refund.status === 'failed' || refund.canRetrySubmission ? startRefund : '');
  }
  function exceptionCard(item) {
    const reasons = {late_success_after_close: '支付尝试结束后收到成功结果', competing_order_exists: '同一主体已有另一笔有效订单', order_not_payable: '原订单当前不可收款'};
    const facts = pair('加盟订单', item.orderId) + pair('渠道交易号', item.transactionId) + pair('渠道商户订单号', item.outTradeNo)
      + pair('交易金额', centsText(item.amountCents)) + pair('异常原因', reasons[item.reason] || item.reason) + pair('登记时间', formatTime(item.createdAt));
    let content;
    if (item.status === 'resolved') {
      const [decision, ...note] = String(item.resolution || '').split(':');
      const proof = item.resolutionEvidence;
      const names = {refunded: proof?.providerRefundId ? '已核验全额退款' : '历史退款记录', credited: '已补记入原单', dismissed: '已核实原单入账'};
      content = pair('处理结果', names[decision] || decision) + pair('核对说明', note.join(':')) + pair('经办人', item.resolvedBy) + pair('核销时间', formatTime(item.resolvedAt))
        + (proof?.refundId ? pair('原路退款单', proof.refundId) + pair('渠道退款凭证', proof.providerRefundId) + pair('核验退款金额', centsText(proof.amountCents)) : '');
    } else {
      const actions = select('decision', '核销方式', [['', '请选择'], ['credited', '将到账补记入原单'], ['refunded', '核验已全额退款'], ['dismissed', '核验同笔交易已入账并驳回']], '', 'required')
        + area('note', '核对说明', '', 'required minlength="2" maxlength="500"') + submit('核验并结案');
      content = exceptionRefundMarkup(item) + `<form data-newflow="payment-exception-resolve" data-id="${esc(item.id)}">${actions}</form>`;
    }
    return `<article class="record" data-exception="${esc(item.id)}"><div class="record-top"><h3>${esc(item.organization || item.ownerId)}</h3><div class="actions">${button('查看原单', 'nf-order-detail', {id: item.orderId})}${button('查看该主体订单', 'nf-owner-orders', {owner: item.ownerId})}</div></div>${facts}${content}</article>`;
  }
  function exceptionPanelMarkup(items, status) {
    const resolved = status === 'resolved';
    const filter = select('nfExceptionStatus', '渠道异常范围', [['open', '待核对'], ['resolved', '已核销']], resolved ? 'resolved' : 'open', 'data-nf-filter="exceptionStatus"');
    const title = resolved ? '已核销的渠道交易' : '渠道交易待核对';
    return `<section class="panel"><div class="panel-head"><h3>${title}</h3>${filter}</div>${items.length ? items.map(exceptionCard).join('') : empty(resolved ? '暂无已核销交易。' : '暂无待核对交易。')}</section>`;
  }
  function renderOrders() {
    const s = state.orders || {items: [], organizations: [], filters: {}};
    const f = s.filters || {};
    const rows = s.items || [];
    const filters = `<div class="filters">${select('nfStatus', '订单状态', [['', '全部状态'], ...Object.entries(orderStatuses)], f.status || '', 'data-nf-filter="status" data-nf-page="orders"')}
      ${select('nfOwner', '加盟主体', [['', '全部主体'], ...(s.organizations || []).map(o => [o.id, o.name || o.id])], f.owner || '', 'data-nf-filter="owner" data-nf-page="orders"')}
      ${field('nfQ', '搜索订单或主体', f.q || '', 'search', 'data-nf-filter="q" data-nf-page="orders" placeholder="订单编号或主体名称"')}</div>`;
    const exceptionPanel = exceptionPanelMarkup(s.exceptions || [], f.exceptionStatus);
    const table = rows.length ? `<section class="panel"><div class="panel-head"><h3>加盟费订单</h3><small>金额为原单整数分，退款单独留痕</small></div><div class="table-wrap"><table><thead><tr><th>订单 / 主体</th><th>金额</th><th>状态</th><th>锁价截止</th><th>款项申请</th><th>操作</th></tr></thead><tbody>${rows.map(orderRow).join('')}</tbody></table></div></section>` : empty('当前筛选暂无加盟订单。');
    return heading('加盟订单', '原单金额与状态、到账确认、款项核对与退款办理；双端处理同一条原单。') + `<div data-nf-page="orders"></div>` + exceptionPanel + filters + table;
  }
  function orderRow(o) {
    return `<tr><td><strong>${esc(o.id)}</strong><small>${esc(o.organization || o.ownerId)} · ${esc(formatTime(o.createdAt))}</small></td>
      <td>${esc(centsText(o.amountCents))}${o.refundAmountCents ? `<small>已退 ${esc(centsText(o.refundAmountCents))}</small>` : ''}</td>
      <td>${chipText(o.status, orderStatuses, orderTones)}${(o.reconciliationRequired || o.ownerReconciliationRequired) ? '<small class="pill bad">待核对</small>' : ''}</td>
      <td>${o.lockedUntil ? esc(formatTime(o.lockedUntil)) : '—'}</td>
      <td>${(o.fundRequests || []).length || '—'}</td>
      <td><button type="button" class="table-action" data-action="nf-order-detail" data-id="${esc(o.id)}">查看原单 ↗</button></td></tr>`;
  }
  function orderDetailMarkup(o, checkedTrade) {
    const facts = [pair('订单编号', o.id), pair('加盟主体', o.organization || o.ownerId), pair('订单金额（整数分 ' + (o.amountCents ?? '—') + '）', centsText(o.amountCents)),
      pair('币种', o.currency === 'CNY' ? '人民币' : (o.currency || '—')), pair('当前状态', orderStatuses[o.status] || o.status), pair('创建时间', formatTime(o.createdAt))];
    if (o.lockedUntil) facts.push(pair('锁价截止', formatTime(o.lockedUntil)));
    if (o.reconciliationRequired || o.ownerReconciliationRequired) facts.push(pair('渠道核对', '该主体有渠道交易待总部核对，核清前不能继续付款'));
    if (o.paidAt) facts.push(pair('支付核验时间', formatTime(o.paidAt)));
    if (o.paymentId) facts.push(pair('支付尝试', o.paymentId));
    if (o.confirmedAt) facts.push(pair('到账确认时间', formatTime(o.confirmedAt)), pair('确认人', o.confirmedBy));
    if (o.refundAmountCents) facts.push(pair('已退款金额', centsText(o.refundAmountCents)));
    if (o.exceptionRefundAmountCents) facts.push(pair('已退回的异常来款', centsText(o.exceptionRefundAmountCents)));
    if (o.supersededBy) facts.push(pair('已被新订单替代', o.supersededBy));
    const channelStates = {SUCCESS: '渠道已支付', CLOSED: '支付尝试已关闭', NOTPAY: '渠道未支付', NOT_FOUND: '渠道未找到交易', USERPAYING: '用户支付中', PAYERROR: '渠道支付失败', REFUND: '渠道正在退款'};
    const paymentCheck = o.paymentId && owner()?.actor === 'manager' && o.ownerReconciliationRequired && o.status === 'pending_payment'
      ? `<form data-newflow="order-check-payment" data-id="${esc(o.id)}" data-payment="${esc(o.paymentId)}"><div class="form-actions"><button class="button" type="submit" name="step" value="query">查询原支付尝试</button><button class="button" type="submit" name="step" value="cancel">核实未付并关闭过期尝试</button></div></form>` : '';
    if (checkedTrade) facts.push(pair('本次渠道核查', channelStates[checkedTrade] || checkedTrade));
    const confirmForm = o.status === 'paid_pending_confirm'
      ? `<form data-newflow="order-confirm" data-id="${esc(o.id)}">${notice('请先在企业账户核实到账，再确认开通。确认后该主体导入账号全部激活，双方收到站内通知。兼任该主体负责人的总管理员须由另一位办理。', true)}${submit('确认到账')}</form>` : '';
    const funds = (o.fundRequests || []).length
      ? '<h3 class="section-title">款项核对与退款申请</h3>' + o.fundRequests.map(fundCard).join('')
      : empty('该订单暂无核对或退款申请。');
    const trail = o.trail?.length ? `<h3 class="section-title">处理时间线</h3><ol class="timeline">${o.trail.map(t => `<li><b>${esc(t.action || '处理')}</b><small>${esc(formatTime(t.at))} · ${esc(t.subject || t.actor || '')}</small>${t.note ? `<p>${esc(t.note)}</p>` : ''}${t.amountCents ? `<p>金额 ${esc(centsText(t.amountCents))}</p>` : ''}</li>`).join('')}</ol>` : '';
    return `<h3 class="section-title">原单信息</h3>${facts.join('')}${paymentCheck}${confirmForm}${funds}${trail}`;
  }
  function fundCard(f) {
    const reviewForm = f.status === 'pending'
      ? `<form data-newflow="fund-review" data-fund="${esc(f.id)}">${area('note', '审核意见（退回必填）', '', 'maxlength="800"')}<div class="form-actions"><button class="button" type="submit" name="decision" value="return">退回申请</button><button class="button primary" type="submit" name="decision" value="approve">审核通过</button></div></form>` : '';
    const refundSection = f.type === 'refund' && f.status === 'approved' ? refundCard(f) : '';
    return `<article class="record"><div class="record-top"><h3>${esc(fundTypes[f.type] || f.type)} · ${esc(f.id)}</h3>${chipText(f.status, fundStatuses, fundTones)}</div>
      ${f.amountCents != null ? pair('申请金额', centsText(f.amountCents)) : ''}
      ${pair('申请原因', f.reason)}${pair('提交时间', formatTime(f.createdAt))}
      ${f.reviewNote ? pair('审核意见', f.reviewNote) : ''}${f.reviewedBy ? pair('审核人', f.reviewedBy) : ''}${f.reviewedAt ? pair('审核时间', formatTime(f.reviewedAt)) : ''}
      ${f.refundedOn ? pair('退款完成日期', f.refundedOn) : ''}
      ${f.status === 'recorded' ? pair('渠道退款凭证', f.reference || '—') + notice('渠道退款已核验成功，该主体加盟权限已按规则收回；原付款单仍可查看。', true) : f.refundStatus ? pair('退款单状态', refundStatuses[f.refundStatus] || f.refundStatus) : ''}
      ${reviewForm}${refundSection}</article>`;
  }
  function refundCard(f) {
    const refund = lastRefunds.get(f.id);
    if (!refund) return `<form data-newflow="refund-execute" data-fund="${esc(f.id)}">${notice('审核通过后从原支付渠道发起退款。Mock 环境发起后须模拟渠道结果；渠道核实成功后该主体加盟权限收回，原付款单仍可查看。', true)}${submit('发起渠道退款')}</form>`;
    const actions = refund.status === 'pending'
      ? `<div class="actions">${refund.adapterMode === 'mock' ? button('模拟退款成功', 'nf-refund-simulate', {refund: refund.id, outcome: 'success'}, 'primary') + button('模拟退款失败', 'nf-refund-simulate', {refund: refund.id, outcome: 'failed'}) : ''}${button('查询退款状态', 'nf-refund-query', {refund: refund.id})}</div>`
      : refund.status === 'failed'
        ? `<div class="actions">${button('重新查询退款状态', 'nf-refund-query', {refund: refund.id})}</div>${notice('渠道退款未成功：退款处理期间及失败时该主体沿用原权限。', true)}`
        : notice('渠道退款已核验成功，该主体加盟权限已按规则收回；原付款单仍可查看。', true);
    return `<div class="record"><div class="record-top"><h3>渠道退款单 · ${esc(refund.id)}</h3>${chipText(refund.status, refundStatuses, refundTones)}</div>
      ${pair('退款金额（整数分 ' + (refund.amountCents ?? '—') + '）', centsText(refund.amountCents))}${pair('渠道', refund.channel === 'wechat' ? '微信支付' : (refund.channel || '—'))}
      ${pair('办理模式', refund.adapterMode === 'mock' ? '模拟' : '真实渠道')}${refund.providerRefundId ? pair('渠道退款凭证', refund.providerRefundId) : ''}${actions}</div>`;
  }
  async function openOrder(id, checkedTrade) {
    const start = owner();
    const order = await api('/franchise/orders/' + encodeURIComponent(id));
    if (!stillOwner(start)) return;
    currentOrderId = id;
    modal('加盟订单原单 · ' + id, orderDetailMarkup(order, checkedTrade));
    return order;
  }

  // ---------- 招生目录 ----------
  function renderCatalog() {
    const s = state.catalog || {data: {programs: [], courses: []}, outlets: []};
    const programs = s.data?.programs || [];
    const courses = s.data?.courses || [];
    const outletName = id => (s.outlets || []).find(o => o.id === id)?.name || id;
    const programRows = programs.map(p => {
      const actions = p.status === 'draft' ? button('发布项目', 'nf-program-status', {id: p.id, status: 'published'}, 'soft')
        : p.status === 'published' ? button('归档项目', 'nf-program-status', {id: p.id, status: 'archived'}, 'soft')
        : button('恢复草稿', 'nf-program-status', {id: p.id, status: 'draft'}, 'soft');
      return `<tr><td><strong>${esc(p.name)}</strong><small>${esc(p.id)}</small></td><td>${chipText(p.status, programStatuses, {draft: 'warn', published: 'good', archived: ''})}</td>
        <td>V${esc(p.version)}</td><td>${esc(formatTime(p.updatedAt))}</td><td><div class="row-actions">${actions}</div></td></tr>`;
    }).join('');
    const courseRows = courses.map(c => {
      const required = c.materials?.required || [], optional = c.materials?.optional || [];
      const statusAction = c.status === 'draft' ? button('配置并发布', 'nf-course-status', {id: c.id, status: 'published'}, 'soft')
        : c.status === 'published' ? button('归档课程', 'nf-course-status', {id: c.id, status: 'archived'}, 'soft')
        : button('恢复草稿', 'nf-course-status', {id: c.id, status: 'draft'}, 'soft');
      const actions = button('材料清单', 'nf-course-materials', {id: c.id}, 'soft') + statusAction;
      return `<tr><td><strong>${esc(c.name)}</strong><small>${esc(c.id)} · ${esc(programs.find(p => p.id === c.programId)?.name || c.programId)}</small></td>
        <td>${chipText(c.status, programStatuses, {draft: 'warn', published: 'good', archived: ''})}</td>
        <td><span title="${esc(required.join('、'))}">必传 ${required.length} 项</span>${required.length ? `<small>${esc(required.join('、'))}</small>` : ''}<span title="${esc(optional.join('、'))}">选传 ${optional.length} 项</span>${optional.length ? `<small>${esc(optional.join('、'))}</small>` : ''}</td>
        <td>${(c.applicableOutlets || []).length ? esc((c.applicableOutlets || []).map(outletName).join('、')) : '—'}</td>
        <td>${esc(formatTime(c.updatedAt))}</td><td><div class="row-actions">${actions}</div></td></tr>`;
    }).join('');
    return heading('招生目录', '项目与课程由总部发布；课程材料要求与适用网点决定学员报名范围。')
      + `<div data-nf-page="catalog"></div>`
      + panel('招生项目', notice('项目须先发布，课程才能发布；归档项目会同时归档其已发布课程。', true) + `<div class="actions">${button('新增项目', 'nf-program-create', {}, 'primary', 'plus')}</div>
        ${programs.length ? `<div class="table-wrap"><table><thead><tr><th>项目</th><th>状态</th><th>版本</th><th>更新时间</th><th>操作</th></tr></thead><tbody>${programRows}</tbody></table></div>` : empty('暂无招生项目，请先新增。')}`)
      + panel('招生课程', `<div class="actions">${button('新增课程', 'nf-course-create', {}, 'primary', 'plus')}</div>
        ${courses.length ? `<div class="table-wrap"><table><thead><tr><th>课程 / 项目</th><th>状态</th><th>材料要求</th><th>适用网点</th><th>更新时间</th><th>操作</th></tr></thead><tbody>${courseRows}</tbody></table></div>` : empty('暂无课程，请先新增。')}`);
  }
  function outletChecks(outlets, selected) {
    const usable = (outlets || []).filter(o => o.status !== 'closed');
    return usable.length ? usable.map(o => `<label class="check"><input type="checkbox" name="applicableOutlets" value="${esc(o.id)}" ${selected?.includes(o.id) ? 'checked' : ''}>${esc(o.name)}（${esc(o.city || o.id)}${o.status === 'paused' ? ' · 暂停营业' : ''}）</label>`).join('')
      : notice('暂无可分配网点。网点获批后再为课程配置适用网点。', true);
  }
  function openProgramCreate() {
    modal('新增招生项目', `<form data-newflow="program-create">${field('name', '项目名称', '', 'text', 'required maxlength="80"')}${area('reason', '设立依据', '', 'required minlength="2" maxlength="500"')}${submit('创建草稿项目')}</form>`);
  }
  function openProgramStatus(d) {
    const program = (state.catalog?.data?.programs || []).find(p => p.id === d.id);
    if (!program) throw Error('项目不存在或已刷新，请重试');
    const labels = {published: '发布项目', archived: '归档项目', draft: '恢复为草稿'};
    modal(labels[d.status] || '调整项目状态', `<form data-newflow="program-status" data-id="${esc(d.id)}" data-status="${esc(d.status)}">${pair('项目', program.name)}${pair('当前状态', programStatuses[program.status] || program.status)}${area('reason', '操作依据', '', 'required minlength="2" maxlength="500"')}${submit('确认' + (labels[d.status] || '调整'))}</form>`);
  }
  function openCourseCreate() {
    const programs = (state.catalog?.data?.programs || []).filter(p => p.status !== 'archived');
    if (!programs.length) throw Error('请先创建招生项目，再新增课程');
    modal('新增课程', `<form data-newflow="course-create">${select('programId', '所属项目', programs.map(p => [p.id, p.name + '（' + (programStatuses[p.status] || p.status) + '）']))}
      ${field('name', '课程名称', '', 'text', 'required maxlength="80"')}
      ${field('materialsRequired', '必传材料（顿号或逗号分隔，最多10项）', '', 'text', 'placeholder="身份证复印件、学历证明"')}
      ${field('materialsOptional', '选传材料（顿号或逗号分隔，最多10项）', '', 'text', 'placeholder="健康证明"')}
      ${notice('学员提交报名时须上传全部必传材料；材料清单保存后随课程版本留痕。', true)}
      ${area('reason', '设立依据', '', 'required minlength="2" maxlength="500"')}${submit('创建草稿课程')}</form>`);
  }
  function openCourseMaterials(d) {
    const course = (state.catalog?.data?.courses || []).find(c => c.id === d.id);
    if (!course) throw Error('课程不存在或已刷新，请重试');
    const required = (course.materials?.required || []).join('、');
    const optional = (course.materials?.optional || []).join('、');
    modal('修改课程材料清单', `<form data-newflow="course-materials" data-id="${esc(course.id)}">
      ${pair('课程', course.name)}${notice('修改后，退回中的报名原单会按新清单提示并允许逐项补齐。', true)}
      ${field('materialsRequired', '必传材料（顿号或逗号分隔，最多10项）', required, 'text')}
      ${field('materialsOptional', '选传材料（顿号或逗号分隔，最多10项）', optional, 'text')}
      ${area('reason', '修改依据', '', 'required minlength="2" maxlength="500"')}${submit('保存材料清单')}</form>`);
  }
  function openCourseStatus(d) {
    const course = (state.catalog?.data?.courses || []).find(c => c.id === d.id);
    if (!course) throw Error('课程不存在或已刷新，请重试');
    if (d.status === 'published') {
      const program = (state.catalog?.data?.programs || []).find(p => p.id === course.programId);
      if (program && program.status !== 'published') throw Error('所属项目未发布，请先发布项目');
      modal('发布课程并配置适用网点', `<form data-newflow="course-status" data-id="${esc(d.id)}" data-status="published">
        ${pair('课程', course.name)}${pair('必传材料', (course.materials?.required || []).join('、') || '无')}${pair('选传材料', (course.materials?.optional || []).join('、') || '无')}
        <h3 class="section-title">适用网点（发布后学员方可报名）</h3>${outletChecks(state.catalog?.outlets, course.applicableOutlets)}
        ${area('reason', '发布依据', '', 'required minlength="2" maxlength="500"')}${submit('发布课程')}</form>`);
    } else {
      const labels = {archived: '归档课程', draft: '恢复为草稿'};
      modal(labels[d.status] || '调整课程状态', `<form data-newflow="course-status" data-id="${esc(d.id)}" data-status="${esc(d.status)}">${pair('课程', course.name)}${pair('当前状态', programStatuses[course.status] || course.status)}${area('reason', '操作依据', '', 'required minlength="2" maxlength="500"')}${submit('确认' + (labels[d.status] || '调整'))}</form>`);
    }
  }

  // ---------- 学员申请 ----------
  function renderEnrollments() {
    const s = state.enrollments || {items: [], outlets: [], filters: {}};
    const f = s.filters || {};
    const rows = s.items || [];
    const filters = `<div class="filters">${select('nfStatus', '申请状态', [['', '全部状态'], ...Object.entries(enrollmentStatuses)], f.status || '', 'data-nf-filter="status" data-nf-page="enrollments"')}
      ${select('nfOutlet', '网点', [['', '全部网点'], ...(s.outlets || []).map(o => [o.id, o.name])], f.outlet || '', 'data-nf-filter="outlet" data-nf-page="enrollments"')}</div>`;
    const table = rows.length ? `<section class="panel"><div class="panel-head"><h3>学员报名申请</h3><small>撤权主体的待审报名由总部在此办理</small></div><div class="table-wrap"><table><thead><tr><th>申请 / 学员</th><th>网点</th><th>项目 · 课程</th><th>版本</th><th>状态</th><th>提交时间</th><th>操作</th></tr></thead><tbody>${rows.map(enrollmentRow).join('')}</tbody></table></div></section>` : empty('当前筛选暂无学员申请。');
    return heading('学员申请', s.scope === 'assignee' ? '办理总部指派给本人的报名申请。' : '审核学员报名、退回补件并登记改派备注；审批记录保留在原单。') + `<div data-nf-page="enrollments"></div>` + filters + table;
  }
  function enrollmentRow(e) {
    return `<tr><td><strong>${esc(e.id)}</strong><small>${esc(e.name)}</small></td><td>${esc(e.outletName)}</td>
      <td>${esc(e.programName)}<small>${esc(e.courseName)}</small></td><td>V${esc(e.version)}</td>
      <td>${chipText(e.status, enrollmentStatuses, enrollmentTones)}</td><td>${esc(formatTime(e.createdAt))}</td>
      <td><button type="button" class="table-action" data-action="nf-enrollment-detail" data-id="${esc(e.id)}">查看申请 ↗</button></td></tr>`;
  }
  function enrollmentDetailMarkup(e) {
    const facts = [pair('申请编号', e.id), pair('学员', e.name), pair('联系邮箱', e.email || '—'), pair('网点', e.outletName),
      pair('项目', e.programName), pair('课程', e.courseName), pair('当前版本', 'V' + e.version), pair('状态', enrollmentStatuses[e.status] || e.status),
      pair('提交时间', formatTime(e.createdAt))];
    facts.push(pair('当前经办', e.assignee ? ((e.assignee.name || e.assignee.subject) + '（' + (e.assignee.role === 'ops' ? '运营' : '负责人') + '）') : '本网点授权负责人'));
    if (e.phone) facts.push(pair('已验证手机号', e.phone));
    if (e.note) facts.push(pair('学员备注', e.note));
    if (e.returnNote) facts.push(pair('退回原因', e.returnNote));
    const materials = (e.materials || []).length ? '<h3 class="section-title">报名材料</h3><div class="actions">' + e.materials.map(m => button('查看 ' + (m.revision ? 'V' + m.revision + ' · ' : '') + m.name, 'nf-material', {id: m.id, type: m.type}, 'soft')).join('') + '</div>' : '<h3 class="section-title">报名材料</h3>' + empty('本次提交未上传附件。');
    const history = (e.history || []).length ? `<h3 class="section-title">版本历史</h3><ol class="timeline">${e.history.map(h => `<li><b>V${esc(h.version)} · ${esc(enrollmentStatuses[h.status] || h.status)}</b><small>${esc(formatTime(h.at))} · ${esc(h.by || '')}</small><p>${esc(h.note || '')}</p><p>材料 ${esc(h.materialsCount ?? 0)} 项</p></li>`).join('')}</ol>` : '';
    const review = e.status === 'pending'
      ? `<form data-newflow="enrollment-review" data-id="${esc(e.id)}">${select('action', '处理方式', [['approve', '审批通过（关联培训记录）'], ['return', '退回补件（写明需补齐内容）']])}${area('note', '审批意见（退回必填，保留在原单）', '', 'maxlength="800"')}${submit('记录审批结果')}</form>`
      : e.status === 'cancel_requested'
        ? `<form data-newflow="enrollment-review" data-id="${esc(e.id)}">${select('action', '取消处理', [['cancelReject', '驳回取消（报名继续有效）'], ['cancelApprove', '同意取消']])}${area('note', '审批意见', '', 'maxlength="800"')}${submit('记录取消处理')}</form>`
        : '';
    const assignable = ['pending', 'returned', 'cancel_requested'].includes(e.status);
    const assigneeOptions = [['', '选择接办人员'], ...(state.enrollments?.assignees || []).map(x => [x.value, x.label + '（' + x.role + '）'])];
    const reassign = assignable && assigneeOptions.length > 1
      ? `<form data-newflow="enrollment-reassign" data-id="${esc(e.id)}">${select('assigneeSubject', '改派给', assigneeOptions)}<div class="form-actions">${area('reason', '改派原因（必填，保留原与新经办人）', '', 'required minlength="2" maxlength="500"')}${submit('改派并保留原单')}</div></form>`
      : '';
    const assigneeHistory = (e.assigneeHistory || []).length
      ? '<h3 class="section-title">改派记录</h3><ol class="timeline">' + e.assigneeHistory.map(h => `<li><b>${esc(h.from?.name || h.from?.subject || '原经办')} → ${esc(h.to?.name || h.to?.subject)}</b><small>${esc(formatTime(h.at))} · ${esc(h.by || '')}</small><p>${esc(h.reason || '')}</p></li>`).join('') + '</ol>'
      : '';
    return `<h3 class="section-title">申请信息</h3>${facts.join('')}${materials}${history}${assigneeHistory}${review}${reassign}`;
  }
  async function openEnrollment(id) {
    const start = owner();
    const detail = await api('/enrollments/' + encodeURIComponent(id));
    if (!stillOwner(start)) return;
    currentEnrollmentId = id;
    modal('学员申请 · ' + id, enrollmentDetailMarkup(detail));
    return detail;
  }
  async function viewMaterial(d) {
    const start = owner();
    const result = await api('/files/' + encodeURIComponent(d.id), {binary: true});
    if (!stillOwner(start)) return;
    releaseUrl();
    objectUrl = URL.createObjectURL(result.blob);
    const type = d.type || result.type || '';
    const body = type.startsWith('image/')
      ? `<img src="${objectUrl}" style="max-width:100%;max-height:65vh" alt="报名材料">`
      : `<embed src="${objectUrl}" type="${esc(type)}" style="width:100%;height:60vh">`;
    modal('报名材料预览', body + notice('材料仅对本人、授权负责人和总部按用途授权的账号可见。', true));
    dialog()?.addEventListener('close', releaseUrl, {once: true});
  }

  // ---------- 动作 ----------
  async function action(d, trigger) {
    if (d.action === 'nf-owner-orders') {
      state.orders.filters = {...state.orders.filters, q: '', status: '', owner: d.owner};
      await refresh();
      document.querySelector('[name="nfOwner"]')?.focus();
      return;
    }
    if (d.action === 'nf-order-detail') return openOrder(d.id);
    if (d.action === 'nf-enrollment-detail') return openEnrollment(d.id);
    if (d.action === 'nf-program-create') return openProgramCreate();
    if (d.action === 'nf-program-status') return openProgramStatus(d);
    if (d.action === 'nf-course-create') return openCourseCreate();
    if (d.action === 'nf-course-materials') return openCourseMaterials(d);
    if (d.action === 'nf-course-status') return openCourseStatus(d);
    if (d.action === 'nf-material') return viewMaterial(d);
    if (d.action === 'nf-refund-simulate' || d.action === 'nf-refund-query') return refundStep(d);
    throw Error('未知操作');
  }
  async function refundStep(d) {
    if (d.action === 'nf-refund-simulate') {
      const refund = await api('/franchise/admin/refunds/' + encodeURIComponent(d.refund) + '/simulate', {method: 'POST', body: {outcome: d.outcome}});
      rememberRefund(refund);
      toast(d.outcome === 'success' ? '模拟渠道退款成功，已核验' : '模拟渠道退款失败');
    } else {
      const refund = await api('/franchise/admin/refunds/' + encodeURIComponent(d.refund));
      rememberRefund(refund);
    }
    if (!d.exception && currentOrderId && detailOpen()) await openOrder(currentOrderId);
    await refresh();
  }
  function rememberRefund(refund) {
    if (!refund?.requestId) return;
    lastRefunds.set(refund.requestId, refund);
  }

  function parseRoster(text) {
    const rows = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      .map(line => {
        const parts = line.split(/[,，\t]/).map(x => x.trim());
        if (parts.length !== 3 || parts.some(x => !x)) throw Error('每行须为“加盟主体,负责人姓名,手机号”三段，请检查第 “' + line.slice(0, 30) + '” 行');
        return {organization: parts[0], managerName: parts[1], mobile: parts[2]};
      });
    if (!rows.length || rows.length > 200) throw Error('名册须为1—200行');
    return rows;
  }

  async function save(f, trigger) {
    if (!trigger && f.dataset.newflow === 'fund-review') throw Error('请点击“审核通过”或“退回申请”完成审批');
    const kind = f.dataset.newflow;
    if (f.getAttribute('aria-busy') === 'true') return;
    f.setAttribute('aria-busy', 'true');
    f.querySelector('.form-error')?.remove();
    const controls = [...f.elements].filter(x => !x.disabled);
    controls.forEach(x => {x.disabled = true;});
    try {
      if (kind === 'account-outlets') {
        const outlets = [...f.querySelectorAll('input[name="outlets"]:checked')].map(input => input.value);
        await api('/franchise/admin/accounts/' + encodeURIComponent(f.dataset.id) + '/outlets', {method: 'POST', body: {outlets, reason: f.elements.reason.value.trim()}});
        toast('本人网点授权已保存');
        return;
      }
      if (kind === 'plan') {
        const amountCents = yuanValue(f.elements.amountYuan.value);
        await api('/franchise/plan', {method: 'POST', body: {amountCents, reason: f.elements.reason.value.trim()}});
        toast('加盟费已保存为新价格版本');
        state.franchise = {...state.franchise, preview: state.franchise?.preview || null};
      } else if (kind === 'import') {
        const result = await api('/franchise/import/preview', {method: 'POST', body: {rows: parseRoster(f.elements.rows.value), reason: f.elements.reason.value.trim()}});
        state.franchise = {...state.franchise, preview: result};
        toast(result.errorCount ? '存在校验错误，请修正后重新预览' : '校验通过，请确认导入');
      } else if (kind === 'import-commit') {
        const result = await api('/franchise/import/commit', {method: 'POST', body: {id: f.dataset.id}});
        state.franchise = {...state.franchise, preview: result};
        toast('名册已导入，主体与负责人账号已创建');
      } else if (kind === 'order-confirm') {
        await api('/franchise/admin/orders/' + encodeURIComponent(f.dataset.id) + '/confirm', {method: 'POST', body: {}});
        toast('加盟到账已确认，主体账号已激活');
        if (detailOpen()) await openOrder(f.dataset.id);
      } else if (kind === 'enrollment-reassign') {
        const assigneeSubject = f.elements.assigneeSubject.value;
        if (!assigneeSubject) throw Error('请选择接办人员');
        await api('/enrollments/' + encodeURIComponent(f.dataset.id) + '/reassign', {method: 'POST', body: {
          assigneeSubject, reason: f.elements.reason.value.trim(),
        }});
        toast('已改派并保留原单');
        if (currentEnrollmentId) await openEnrollment(currentEnrollmentId);
      } else if (kind === 'fund-review') {
        const decision = trigger?.value;
        if (!['approve', 'return'].includes(decision)) throw Error('请选择审核通过或退回申请');
        const note = f.elements.note.value.trim();
        if (decision === 'return' && !note) throw Error('退回申请须填写审核意见');
        await api('/franchise/admin/requests/' + encodeURIComponent(f.dataset.fund) + '/review', {method: 'POST', body: {decision, ...(note ? {note} : {})}});
        toast(decision === 'approve' ? '申请已审核通过' : '申请已退回');
        if (currentOrderId) await openOrder(currentOrderId);
      } else if (kind === 'exception-refund') {
        const refundId = f.elements.refundId?.value.trim();
        await api('/franchise/admin/payment-exceptions/' + encodeURIComponent(f.dataset.id) + '/refund', {method: 'POST', body: refundId ? {refundId} : {}});
        toast(refundId ? '已查询历史退款，请核对渠道结果' : '原路退款单已登记，请核对渠道结果');
      } else if (kind === 'payment-exception-resolve') {
        await api('/franchise/admin/payment-exceptions/' + encodeURIComponent(f.dataset.id) + '/resolve', {method: 'POST', body: {decision: f.elements.decision.value, note: f.elements.note.value.trim()}});
        toast('渠道异常已完成核对并留痕');
      } else if (kind === 'order-check-payment') {
        const step = trigger?.value === 'cancel' ? 'cancel' : 'query';
        const result = await api('/franchise/orders/' + encodeURIComponent(f.dataset.id) + '/pay/' + step, {method: 'POST', body: {paymentId: f.dataset.payment}});
        const observed = result.providerTradeState || (result.paymentStatus === 'cancelled' ? 'CLOSED' : '');
        await openOrder(f.dataset.id, observed);
        await refresh();
        toast('已更新原支付尝试的渠道结果');
        return;
      } else if (kind === 'refund-execute') {
        const refund = await api('/franchise/admin/requests/' + encodeURIComponent(f.dataset.fund) + '/refund', {method: 'POST', body: {}});
        rememberRefund(refund);
        toast('渠道退款已发起' + (refund.adapterMode === 'mock' ? '，请在模拟环境核验结果' : '，结果以渠道核验为准'));
        if (currentOrderId) await openOrder(currentOrderId);
      } else if (kind === 'program-create') {
        await api('/catalog/programs', {method: 'POST', body: {name: f.elements.name.value.trim(), reason: f.elements.reason.value.trim()}});
        toast('项目草稿已创建');
      } else if (kind === 'program-status') {
        await api('/catalog/programs/' + encodeURIComponent(f.dataset.id) + '/status', {method: 'POST', body: {status: f.dataset.status, reason: f.elements.reason.value.trim()}});
        toast('项目状态已更新');
      } else if (kind === 'course-materials') {
        const split = v => String(v || '').split(/[,，、]/).map(x => x.trim()).filter(Boolean);
        await api('/catalog/courses/' + encodeURIComponent(f.dataset.id) + '/materials', {method: 'POST', body: {materials: {required: split(f.elements.materialsRequired.value), optional: split(f.elements.materialsOptional.value)}, reason: f.elements.reason.value.trim()}});
        toast('课程材料清单已更新');
      } else if (kind === 'course-create') {
        const split = v => String(v || '').split(/[,，、]/).map(x => x.trim()).filter(Boolean);
        const materials = {required: split(f.elements.materialsRequired.value), optional: split(f.elements.materialsOptional.value)};
        if (materials.required.length > 10 || materials.optional.length > 10) throw Error('材料清单最多各10项');
        await api('/catalog/courses', {method: 'POST', body: {programId: f.elements.programId.value, name: f.elements.name.value.trim(), materials, reason: f.elements.reason.value.trim()}});
        toast('课程草稿已创建，发布时配置适用网点');
      } else if (kind === 'course-status') {
        const body = {status: f.dataset.status, reason: f.elements.reason.value.trim()};
        if (f.dataset.status === 'published') {
          body.applicableOutlets = [...f.querySelectorAll('[name="applicableOutlets"]:checked')].map(x => x.value);
        }
        await api('/catalog/courses/' + encodeURIComponent(f.dataset.id) + '/status', {method: 'POST', body});
        toast(f.dataset.status === 'published' ? '课程已发布，适用网点已配置' : '课程状态已更新');
      } else if (kind === 'enrollment-review') {
        const act = f.elements.action.value;
        const note = f.elements.note.value.trim();
        if (act === 'return' && !note) throw Error('退回补件须写明需要补齐的内容');
        await api('/enrollments/' + encodeURIComponent(f.dataset.id) + '/review', {method: 'POST', body: {action: act, ...(note ? {note} : {})}});
        toast('审批结果已记录在原单');
        if (currentEnrollmentId) await openEnrollment(currentEnrollmentId);
      } else {
        throw Error('未知表单');
      }
      if (detailOpen() && kind !== 'order-confirm' && kind !== 'fund-review' && kind !== 'refund-execute' && kind !== 'enrollment-review') dialog()?.close();
      await refresh();
    } catch (error) {
      if (!f.isConnected) throw error;
      const message = document.createElement('div');
      message.className = 'form-error';
      message.setAttribute('role', 'alert');
      message.tabIndex = -1;
      message.textContent = error.message;
      f.append(message);
      message.focus();
    } finally {
      f.removeAttribute('aria-busy');
      controls.forEach(x => {x.disabled = false;});
    }
  }

  function render(page) {
    if (page === 'franchise') return renderFranchise();
    if (page === 'orders') return renderOrders();
    if (page === 'catalog') return renderCatalog();
    return renderEnrollments();
  }

  return {handles, load, render, save, action, filter, reset};
}
