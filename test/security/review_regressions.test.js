import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildOpenApiSpec } from '../../src/docs/swagger.js';

const devSessionPath = fileURLToPath(new URL('../../scripts/dev-session.js', import.meta.url));
const devSessionSource = readFileSync(devSessionPath, 'utf8');
const composePath = fileURLToPath(new URL('../../docker-compose.yml', import.meta.url));
const composeSource = readFileSync(composePath, 'utf8');
const mallRoutesPath = fileURLToPath(new URL('../../src/routes/mall.js', import.meta.url));
const mallRoutesSource = readFileSync(mallRoutesPath, 'utf8');
const mallAssetPath = fileURLToPath(new URL('../../src/pages/assets/mall.js', import.meta.url));
const mallAssetSource = readFileSync(mallAssetPath, 'utf8');
const mallCssPath = fileURLToPath(new URL('../../src/pages/assets/mall.css', import.meta.url));
const mallCssSource = readFileSync(mallCssPath, 'utf8');
const syncScriptPath = fileURLToPath(new URL('../../scripts/sync-prod-to-local.sh', import.meta.url));
const syncScriptSource = readFileSync(syncScriptPath, 'utf8');
const contentOpsPath = fileURLToPath(new URL('../../src/admin-app/src/pages/ContentOps.jsx', import.meta.url));
const contentOpsSource = readFileSync(contentOpsPath, 'utf8');

test('开发会话在初始化前以只读方式验证数据库身份', () => {
  const preflightIndex = devSessionSource.indexOf("await preflight.query('BEGIN READ ONLY')");
  const initIndex = devSessionSource.indexOf('await initDb(cfg)');

  assert.ok(preflightIndex >= 0);
  assert.ok(initIndex > preflightIndex);
  assert.match(devSessionSource, /configuredDatabase !== expectedDatabase/);
  assert.match(devSessionSource, /current_database\(\).*current_setting\('bob\.environment', true\)/s);
  assert.match(devSessionSource, /identity\.environment[\s\S]*?development/);
  assert.match(composeSource, /bob\.environment=development/);
  assert.match(devSessionSource, /cfg\.nodeEnv !== 'development'/);
  assert.match(devSessionSource, /devSessionSalt !== sessionSalt/);
  assert.match(devSessionSource, /adminSecret === webSecret/);
  assert.match(devSessionSource, /refreshSessionGlobalVersion\(db, cfg, \{[\s\S]*?force: true,[\s\S]*?throwOnError: true/);
});

test('生产同步在破坏操作前证明目标身份并使用单个恢复事务', () => {
  const dropIndex = syncScriptSource.indexOf("printf '%s\\n' 'DROP SCHEMA public CASCADE;'");
  const beginIndex = syncScriptSource.indexOf("printf '%s\\n' 'BEGIN;'");
  const restoreIndex = syncScriptSource.indexOf('pg_restore --no-owner --no-privileges --file=-');
  const commitIndex = syncScriptSource.indexOf("printf '%s\\n' 'COMMIT;'");
  const psqlIndex = syncScriptSource.indexOf('psql -U "${LOCAL_USER}" -d "${LOCAL_DB}" -v ON_ERROR_STOP=1');
  assert.ok(beginIndex >= 0 && dropIndex > beginIndex);
  assert.ok(restoreIndex > dropIndex && commitIndex > restoreIndex && psqlIndex > commitIndex);
  assert.doesNotMatch(syncScriptSource, /GRANT ALL ON SCHEMA public TO public/i);
  assert.doesNotMatch(syncScriptSource, /pg_restore[^\n]*--single-transaction/);
  for (const guard of [
    'DOCKER_HOST 指向非本地 Unix socket',
    'docker compose ps -q postgres',
    'com.docker.compose.service',
    'bob.environment',
    "current_setting('bob.environment', true)",
  ]) {
    const guardIndex = syncScriptSource.indexOf(guard);
    assert.ok(guardIndex >= 0, `缺少安全校验：${guard}`);
    assert.ok(guardIndex < dropIndex, `${guard} 必须在 DROP SCHEMA 前执行`);
  }
});

test('商城开放事件复用完整刷新并按需加载商品', () => {
  const openingHandler = mallAssetSource.match(
    /if \(eventName === 'opening_changed'\) \{[\s\S]*?return;/,
  )?.[0] || '';
  assert.match(openingHandler, /scheduleRealtimeTask\('opening',[\s\S]*?refreshOpeningOnce\(\)/);
  assert.doesNotMatch(openingHandler, /await loadMallOpening\(\)/);
  assert.match(mallAssetSource, /openingRefreshPromise: null/);
  assert.match(mallAssetSource, /openingRefreshPending: false/);
});

test('商城开放刷新在 in-flight 事件后补跑一次', async () => {
  const functionSource = mallAssetSource.match(
    /function refreshOpeningOnce\(\) \{[\s\S]*?\n  \}/,
  )?.[0] || '';
  assert.ok(functionSource);

  const pendingResolvers = [];
  let calls = 0;
  const state = {
    openingRefreshPromise: null,
    openingRefreshPending: false,
    opening: null,
    products: [],
  };
  const loadMallOpening = () => {
    calls++;
    return new Promise((resolve) => pendingResolvers.push(resolve));
  };
  const refreshOpeningOnce = new Function(
    'state',
    'loadMallOpening',
    'isMallOpen',
    'loadProducts',
    'renderProductsWithFilterAndOrder',
    `${functionSource}; return refreshOpeningOnce;`,
  )(state, loadMallOpening, () => false, async () => [], () => {});

  const first = refreshOpeningOnce();
  await Promise.resolve();
  assert.equal(calls, 1);
  const second = refreshOpeningOnce();
  assert.equal(second, first);
  assert.equal(calls, 1);

  pendingResolvers.shift()();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);
  pendingResolvers.shift()();
  await first;
  assert.equal(state.openingRefreshPromise, null);
  assert.equal(state.openingRefreshPending, false);
});

test('商城开放刷新在失败期间收到事件时继续补跑', async () => {
  const functionSource = mallAssetSource.match(
    /function refreshOpeningOnce\(\) \{[\s\S]*?\n  \}/,
  )?.[0] || '';
  assert.ok(functionSource);

  const pendingRequests = [];
  let calls = 0;
  const state = {
    openingRefreshPromise: null,
    openingRefreshPending: false,
    opening: null,
    products: [],
  };
  const loadMallOpening = () => {
    calls++;
    return new Promise((resolve, reject) => pendingRequests.push({ resolve, reject }));
  };
  const refreshOpeningOnce = new Function(
    'state',
    'loadMallOpening',
    'isMallOpen',
    'loadProducts',
    'renderProductsWithFilterAndOrder',
    `${functionSource}; return refreshOpeningOnce;`,
  )(state, loadMallOpening, () => false, async () => [], () => {});

  const first = refreshOpeningOnce();
  await Promise.resolve();
  const second = refreshOpeningOnce();
  assert.equal(second, first);
  pendingRequests.shift().reject(new Error('首轮失败'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);

  pendingRequests.shift().resolve();
  await first;
  assert.equal(state.openingRefreshPromise, null);
  assert.equal(state.openingRefreshPending, false);

  const terminal = refreshOpeningOnce();
  await Promise.resolve();
  pendingRequests.shift().reject(new Error('最终失败'));
  await assert.rejects(terminal, /最终失败/);
  assert.equal(state.openingRefreshPromise, null);
  assert.equal(state.openingRefreshPending, false);
});

test('公告版本冲突关闭旧编辑器后再刷新列表', () => {
  const conflictHandler = contentOpsSource.match(
    /if \(err\?\.status === 409 && err\?\.code === 'announcement_revision_conflict'\) \{[\s\S]*?return;/,
  )?.[0] || '';
  assert.ok(conflictHandler);
  const closeIndex = conflictHandler.indexOf('setEditing(null)');
  const resetIndex = conflictHandler.indexOf('form.resetFields()');
  const loadIndex = conflictHandler.indexOf('await load()');
  assert.ok(closeIndex >= 0 && resetIndex > closeIndex && loadIndex > resetIndex);
  assert.match(conflictHandler, /编辑窗口已关闭，请基于最新内容重新编辑/);
});

test('生成后的 OpenAPI 描述备份导出和公告编辑版本', () => {
  const spec = buildOpenApiSpec({ baseUrl: 'http://127.0.0.1:8000' });
  const exportSchema = spec.components.schemas.AdminBackupExportResponse;
  assert.deepEqual(exportSchema.required, ['_meta', 'data']);
  assert.equal(exportSchema.additionalProperties, false);
  assert.equal(exportSchema.properties.ok, undefined);
  assert.equal(exportSchema.properties.file, undefined);
  assert.equal(exportSchema.properties.path, undefined);
  assert.equal(exportSchema.properties.meta, undefined);
  assert.ok(spec.paths['/admin/backup/export'].get.responses['403']);

  const listOperation = spec.paths['/admin/content/announcements'].get;
  assert.equal(
    listOperation.responses['200'].content['application/json'].schema.$ref,
    '#/components/schemas/AdminAnnouncementListResponse',
  );
  assert.equal(spec.components.schemas.AdminAnnouncementItem.properties.edit_version.minimum, 1);
  assert.equal(spec.components.schemas.AnnouncementItem.properties.edit_version, undefined);

  const saveOperation = spec.paths['/admin/content/announcements/save'].post;
  assert.equal(saveOperation.requestBody.content['application/json'].schema.properties.edit_version.minimum, 1);
  assert.equal(spec.components.schemas.AdminAnnouncementSaveResponse.properties.edit_version.minimum, 1);
  assert.equal(spec.components.schemas.AnnouncementConflictResponse.properties.current.properties.edit_version.minimum, 1);
});

test('我的挂单查询返回 seller_note 供编辑表单回填', () => {
  const mineRoute = mallRoutesSource.match(
    /router\.get\('\/market\/mine'[\s\S]*?const listingRows = await db\.all\([\s\S]*?return res\.json\(/,
  )?.[0] || '';

  assert.match(mineRoute, /l\.price, l\.seller_note, l\.status/);
  assert.match(mallRoutesSource, /seller_note: row\?\.seller_note \? String\(row\.seller_note\) : ''/);
});

test('移动端弹窗跟随 visualViewport 避让输入法，转账焦点同步切换防遮挡', () => {
  assert.match(mallCssSource, /top:\s*var\(--modal-vv-top,\s*0px\)/);
  assert.match(mallCssSource, /height:\s*var\(--modal-vv-height,\s*100%\)/);
  assert.match(mallCssSource, /max-height:\s*min\(88vh,\s*calc\(100% - 12px\)\)/);
  assert.match(mallCssSource, /html\.modalKeyboardOpen \.modalBox/);
  assert.match(mallCssSource, /\.transferStepSearch #transferKeyword\s*\{[\s\S]*?font-size:\s*16px;/);

  assert.match(mallAssetSource, /window\.visualViewport\.addEventListener\('resize', onModalViewportChange\)/);
  assert.match(mallAssetSource, /window\.visualViewport\.addEventListener\('scroll', onModalViewportChange\)/);
  assert.match(mallAssetSource, /window\.visualViewport\.removeEventListener\('resize', onModalViewportChange\)/);
  assert.match(mallAssetSource, /root\.style\.setProperty\('--modal-vv-top'/);
  assert.match(mallAssetSource, /root\.style\.setProperty\('--modal-vv-height'/);
  assert.match(mallAssetSource, /root\.classList\.toggle\('modalKeyboardOpen', keyboardOpen\)/);
  assert.match(mallAssetSource, /el\.focus\(\{ preventScroll: true \}\)/);
  assert.match(
    mallAssetSource,
    /if \(stepAmount\) stepAmount\.classList\.remove\('hidden'\);[\s\S]*?focusWithoutScroll\(amountBox\);\s*scheduleModalViewportSync\(true\);[\s\S]*?if \(stepSearch\) stepSearch\.classList\.add\('hidden'\);/,
  );
});

test('CDK 权限与商品接口行为回归：普通管理员不可查看或改写 cdk_enabled，超级管理员正常读写', async () => {
  const { matchPathPermission, SUPER_ONLY_PERMISSION_KEYS } = await import('../../src/services/adminPermissionService.js');
  const { adminRouter } = await import('../../src/routes/admin/index.js');
  const permCatalogSource = readFileSync(fileURLToPath(new URL('../../src/services/adminPermissionService.js', import.meta.url)), 'utf8');

  assert.equal(SUPER_ONLY_PERMISSION_KEYS.has('commerce:cdk'), true);
  assert.equal(matchPathPermission('GET', '/cdks'), 'super');
  assert.equal(matchPathPermission('GET', '/cdks/products'), 'super');
  assert.equal(matchPathPermission('POST', '/cdks/generate'), 'super');
  assert.equal(matchPathPermission('POST', '/cdks/delete'), 'super');
  for (const label of ['商品管理', '考勤激励与互动活动', '年会管理', '内容与反馈', '通知模板', '系统与资源', '审计与权限']) {
    assert.ok(permCatalogSource.includes(`group: '${label}'`), `权限目录缺少同步分组：${label}`);
  }

  const router = adminRouter();
  const findHandler = (method, routePath) => {
    const layer = router.stack.find((item) => item.route?.path === routePath && item.route.methods?.[method]);
    assert.ok(layer, `missing route ${method.toUpperCase()} ${routePath}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const createRes = () => ({
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  });

  const store = new Map([
    ['P_EXIST', {
      id: 1,
      product_id: 'P_EXIST',
      product_name: '隐藏CDK商品',
      bob_amount: 50,
      stock: 10,
      limit_per_user: 1,
      limit_round: 1,
      cdk_enabled: 1,
      late_offset_enabled: 0,
      late_offset_max_minutes: null,
      status: 'on',
      sort: 1,
      image_url: '',
      remark: '',
      created_at: 1700000000,
      updated_at: 1700000000,
    }],
  ]);

  const tx = {
    async all() { return Array.from(store.values()).map((r) => ({ ...r })); },
    async get(sql, params = []) {
      if (/^UPDATE mall_products[\s\S]*RETURNING/i.test(sql)) {
        const hit = store.get(params[0]);
        if (!hit || Number(hit.limit_per_user || 0) <= 0) return null;
        hit.limit_round = Math.max(Number(hit.limit_round || 1), 1) + 1;
        return { ...hit };
      }
      if (/FROM mall_products WHERE product_id = \?/i.test(sql)) {
        const hit = store.get(params[0]);
        return hit ? { ...hit } : null;
      }
      return null;
    },
    async run(sql, params = []) {
      if (/^INSERT INTO mall_products/i.test(sql)) {
        const [product_id, product_name, bob_amount, stock, limit_per_user, cdk_enabled, late_offset_enabled, late_offset_max_minutes, status, sort, image_url, remark] = params;
        store.set(product_id, {
          id: store.size + 1,
          product_id,
          product_name,
          bob_amount,
          stock,
          limit_per_user,
          limit_round: 1,
          cdk_enabled,
          late_offset_enabled,
          late_offset_max_minutes,
          status,
          sort,
          image_url,
          remark,
          created_at: 1700000001,
          updated_at: 1700000001,
        });
        return { changes: 1 };
      }
      if (/^UPDATE mall_products SET .*limit_round = COALESCE/i.test(sql)) {
        const row = store.get(params[0]);
        if (row) row.limit_round = Number(row.limit_round || 1) + 1;
        return { changes: row ? 1 : 0 };
      }
      if (/^UPDATE mall_products SET /i.test(sql)) {
        const productId = params[params.length - 1];
        const row = store.get(productId);
        if (row) {
          row.product_name = params[0];
          row.bob_amount = params[1];
          row.stock = params[2];
          row.limit_per_user = params[3];
          row.cdk_enabled = params[4];
        }
        return { changes: row ? 1 : 0 };
      }
      return { changes: 0 };
    },
  };
  const db = {
    ...tx,
    async transaction(fn) { return fn(tx); },
  };
  const listProducts = findHandler('get', '/mall/self/products');
  const saveProduct = findHandler('post', '/mall/self/products');
  const limitRound = findHandler('post', '/mall/self/products/limit-round');

  // 1. 普通管理员读取列表：响应剥离 cdk_enabled
  const normalListRes = createRes();
  await listProducts({ adminAccess: { isSuperAdmin: false }, app: { locals: { db, cfg: {} } } }, normalListRes);
  assert.equal(normalListRes.statusCode, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(normalListRes.body.data[0], 'cdk_enabled'), false);

  // 2. 超级管理员读取列表：响应保留 cdk_enabled
  const superListRes = createRes();
  await listProducts({ adminAccess: { isSuperAdmin: true }, app: { locals: { db, cfg: {} } } }, superListRes);
  assert.equal(superListRes.body.data[0].cdk_enabled, 1);

  // 3. 普通管理员新建商品即使伪造 cdk_enabled=1，也固定存为 0 且响应不含 cdk_enabled
  const normalCreateRes = createRes();
  await saveProduct({
    adminAccess: { isSuperAdmin: false },
    body: { product_id: 'P_NEW_NORMAL', product_name: '普通新品', bob_amount: 20, cdk_enabled: 1, status: 'on' },
    app: { locals: { db, cfg: {} } },
  }, normalCreateRes);
  assert.equal(normalCreateRes.statusCode, 200);
  assert.equal(store.get('P_NEW_NORMAL').cdk_enabled, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(normalCreateRes.body.data, 'cdk_enabled'), false);

  // 4. 普通管理员编辑既有 CDK 商品：保留库中原值 1 且响应不含 cdk_enabled
  const normalEditRes = createRes();
  await saveProduct({
    adminAccess: { isSuperAdmin: false },
    body: { product_id: 'P_EXIST', product_name: '改名后', bob_amount: 60, limit_per_user: 1, cdk_enabled: 0, status: 'on' },
    app: { locals: { db, cfg: {} } },
  }, normalEditRes);
  assert.equal(normalEditRes.statusCode, 200);
  assert.equal(store.get('P_EXIST').cdk_enabled, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(normalEditRes.body.data, 'cdk_enabled'), false);

  // 5. 普通管理员触发限购重开：响应不含 cdk_enabled
  const normalRoundRes = createRes();
  await limitRound({
    adminAccess: { isSuperAdmin: false },
    body: { product_id: 'P_EXIST' },
    app: { locals: { db, cfg: {} } },
  }, normalRoundRes);
  assert.equal(normalRoundRes.statusCode, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(normalRoundRes.body.data, 'cdk_enabled'), false);

  // 6. 超级管理员新建与修改均可正常读写 cdk_enabled
  const superCreateRes = createRes();
  await saveProduct({
    adminAccess: { isSuperAdmin: true },
    body: { product_id: 'P_NEW_SUPER', product_name: '超管新品', bob_amount: 30, cdk_enabled: 1, status: 'on' },
    app: { locals: { db, cfg: {} } },
  }, superCreateRes);
  assert.equal(superCreateRes.statusCode, 200);
  assert.equal(store.get('P_NEW_SUPER').cdk_enabled, 1);
  assert.equal(superCreateRes.body.data.cdk_enabled, 1);

  const superEditRes = createRes();
  await saveProduct({
    adminAccess: { isSuperAdmin: true },
    body: { product_id: 'P_EXIST', product_name: '超管关闭CDK', bob_amount: 60, cdk_enabled: 0, status: 'on' },
    app: { locals: { db, cfg: {} } },
  }, superEditRes);
  assert.equal(superEditRes.statusCode, 200);
  assert.equal(store.get('P_EXIST').cdk_enabled, 0);
  assert.equal(superEditRes.body.data.cdk_enabled, 0);

  // 7. 工作台汇总成功路径：普通管理员不查 redeem_cdks 且不返回 unusedCdks，超级管理员返回完整库存；各指标字段严格对应
  const dashboardSummary = findHandler('get', '/dashboard/summary');
  const buildDashboardDb = (onQuery) => ({
    async get(sql, params = []) {
      onQuery?.(sql, params);
      if (/FROM users$/i.test(sql)) return { c: 42 };
      if (/FROM accounts$/i.test(sql)) return { c: 9876 };
      if (/fulfilled_at IS NULL/i.test(sql)) return { c: 11 };
      if (/fulfilled_at IS NOT NULL/i.test(sql)) return { c: 234 };
      if (/FROM mall_products/i.test(sql)) return { active_count: 9, sold_out_count: 2, low_stock_count: 3 };
      if (/FROM redeem_cdks/i.test(sql)) return { c: 17 };
      if (/FROM charity_contributions/i.test(sql)) return { c: 3006 };
      if (/FROM mall_opening_schedule/i.test(sql)) return { is_open: 0 };
      if (/FROM user_feedback/i.test(sql)) return { c: 4 };
      if (/FROM attendance_late_offsets/i.test(sql)) return { pending_count: 1, succeeded_count: 8, today_count: 2 };
      if (/FROM attendance_reward_records/i.test(sql)) return { rewarded_count: 19, reward_amount: 95 };
      if (/AS today_orders/i.test(sql)) return { today_orders: 6, today_fulfilled: 5 };
      if (/FROM red_packet_activity/i.test(sql)) return { c: 1 };
      if (/FROM auction_activities/i.test(sql)) return { c: 2 };
      if (/FROM gala_events/i.test(sql)) return { c: 1 };
      if (/FROM system_settings/i.test(sql)) return null;
      return { c: 0 };
    },
  });

  const normalSqls = [];
  const normalSummaryRes = createRes();
  await dashboardSummary(
    { adminAccess: { isSuperAdmin: false }, app: { locals: { db: buildDashboardDb((sql) => normalSqls.push(sql)), cfg: {} } } },
    normalSummaryRes,
  );
  assert.equal(normalSummaryRes.statusCode, 200);
  assert.equal(normalSqls.some((sql) => /redeem_cdks/i.test(sql)), false);
  assert.equal(Object.prototype.hasOwnProperty.call(normalSummaryRes.body.data, 'unusedCdks'), false);
  assert.equal(normalSummaryRes.body.data.users, 42);
  assert.equal(normalSummaryRes.body.data.balanceTotal, 9876);
  assert.equal(normalSummaryRes.body.data.pendingOrders, 11);
  assert.equal(normalSummaryRes.body.data.fulfilledOrders, 234);
  assert.equal(normalSummaryRes.body.data.activeProducts, 9);
  assert.equal(normalSummaryRes.body.data.soldOutProducts, 2);
  assert.equal(normalSummaryRes.body.data.lowStockProducts, 3);
  assert.equal(normalSummaryRes.body.data.charityTotal, 3006);
  assert.equal(normalSummaryRes.body.data.mallOpen, false);
  assert.equal(normalSummaryRes.body.data.pendingFeedback, 4);
  assert.equal(normalSummaryRes.body.data.pendingLateOffsets, 1);
  assert.equal(normalSummaryRes.body.data.succeededLateOffsets, 8);
  assert.equal(normalSummaryRes.body.data.todayLateOffsets, 2);
  assert.equal(normalSummaryRes.body.data.todayAttendanceRewarded, 19);
  assert.equal(normalSummaryRes.body.data.todayAttendanceAmount, 95);
  assert.equal(normalSummaryRes.body.data.todayOrders, 6);
  assert.equal(normalSummaryRes.body.data.todayFulfilled, 5);
  assert.equal(normalSummaryRes.body.data.activeRedPackets, 1);
  assert.equal(normalSummaryRes.body.data.activeAuctions, 2);
  assert.equal(normalSummaryRes.body.data.liveGalaEvents, 1);

  const superSqls = [];
  const superSummaryRes = createRes();
  await dashboardSummary(
    { adminAccess: { isSuperAdmin: true }, app: { locals: { db: buildDashboardDb((sql) => superSqls.push(sql)), cfg: {} } } },
    superSummaryRes,
  );
  assert.equal(superSummaryRes.statusCode, 200);
  assert.equal(superSqls.some((sql) => /redeem_cdks/i.test(sql)), true);
  assert.equal(superSummaryRes.body.data.unusedCdks, 17);

  // 8. 工作台汇总查询遇到数据库异常时返回 500，不静默伪造 0 或 mallOpen=true
  const failingDb = {
    async get(sql) {
      if (/mall_opening_schedule/i.test(sql)) throw new Error('db_timeout');
      return { c: 0 };
    },
  };
  const failRes = createRes();
  await dashboardSummary({ adminAccess: { isSuperAdmin: false }, app: { locals: { db: failingDb, cfg: {} } } }, failRes);
  assert.equal(failRes.statusCode, 500);
  assert.match(failRes.body.error, /db_timeout/);
});

test('公益助力记录未筛选项目时也返回全量汇总数据', async () => {
  const { listAdminCharityContributions } = await import('../../src/services/charityService.js');
  const fakeDb = {
    all: async () => [{
      id: 1,
      project_id: 'P1',
      project_name: '测试公益',
      userid: 'u1',
      user_name_snapshot: '张三',
      bob_amount: 50,
      created_at: 1700000000,
    }],
    get: async (sql, params) => {
      assert.doesNotMatch(sql, /WHERE project_id = \?/);
      assert.deepEqual(params, []);
      return { total_bob_amount: 3006, donor_count: 15, contribution_count: 62 };
    },
  };
  const result = await listAdminCharityContributions(fakeDb, { projectId: '', limit: 200 });
  assert.deepEqual(result.summary, {
    project_id: null,
    total_bob_amount: 3006,
    donor_count: 15,
    contribution_count: 62,
  });
  assert.equal(result.rows.length, 1);
});

test('后台信息架构分组、CDK 导航超管隔离、Hash 路由与回退行为一致', async () => {
  const { canAccessNav, navPermissionMap } = await import('../../src/admin-app/src/permissions.js');
  const { buildNavHash, parseNavHash, resolveTabKey } = await import('../../src/admin-app/src/utils/navHash.js');
  const appSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/App.jsx', import.meta.url)), 'utf8');
  const appShellSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/components/AppShell.jsx', import.meta.url)), 'utf8');
  const attendanceSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/pages/Attendance.jsx', import.meta.url)), 'utf8');
  const integrationsSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/pages/Integrations.jsx', import.meta.url)), 'utf8');
  const dashboardSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/pages/Dashboard.jsx', import.meta.url)), 'utf8');

  assert.match(appShellSource, /export const navGroups = \[/);
  assert.match(appShellSource, /key:\s*'cdks'/);
  assert.match(appShellSource, /key:\s*'attendance'/);
  assert.equal(navPermissionMap.cdks, 'super');
  assert.equal(canAccessNav({ isSuperAdmin: false, permissions: ['commerce:view', 'commerce:edit', 'commerce:cdk'] }, 'cdks'), false);
  assert.equal(canAccessNav({ isSuperAdmin: true, permissions: [] }, 'cdks'), true);
  assert.match(attendanceSource, /\/admin\/settings\/late-offset\/records/);
  assert.match(integrationsSource, /attendance_late_offsets/);
  assert.match(integrationsSource, /confirm_clear_late_offsets/);
  assert.match(integrationsSource, /showExternalFallback/);
  assert.match(dashboardSource, /const showCdkMetric = me\?\.isSuperAdmin === true;/);

  // Hash 路由行为测试：合法深链、畸形编码容错、回退默认 Tab 与历史栈推入
  const validKeys = new Set(['dashboard', 'orders', 'content', 'attendance', 'audit', 'integrations', 'cdks', 'users']);
  assert.deepEqual(parseNavHash('#orders/pending', validKeys), { key: 'orders', tab: 'pending' });
  assert.deepEqual(parseNavHash('#audit/roles', validKeys), { key: 'audit', tab: 'roles' });
  assert.deepEqual(parseNavHash('#orders/%', validKeys), { key: 'dashboard', tab: '' });
  assert.deepEqual(parseNavHash('#content/%E0%A4', validKeys), { key: 'dashboard', tab: '' });
  assert.deepEqual(parseNavHash('#unknown/tab', validKeys), { key: 'dashboard', tab: '' });
  assert.equal(buildNavHash('orders', 'pending', validKeys), '#orders/pending');
  assert.equal(buildNavHash('content', '', validKeys), '#content');
  assert.equal(resolveTabKey('feedback', ['faq', 'ann', 'feedback', 'version'], 'faq'), 'feedback');
  assert.equal(resolveTabKey('', ['faq', 'ann', 'feedback', 'version'], 'faq'), 'faq');
  assert.equal(resolveTabKey('invalid', ['reward', 'lateOffset'], 'reward'), 'reward');

  // 权限未解析前不提前挂载页面；子 Tab 切换使用 pushState 保留浏览器前进/后退历史
  assert.match(appSource, /const pageAuthorized = Boolean\(me && \(activeKey === 'myOperations' \|\| canAccessNav\(me, activeKey\)\)\);/);
  assert.match(appSource, /\{pageAuthorized \? \(/);
  assert.match(appSource, /const handleSubTabChange = useCallback\(\(tab\) => \{\s*navigate\(activeKey, \{ tab \}\);/);
});

test('商品编辑核销方式渐进披露、富文本空内容校验与受控属性透传', async () => {
  const { hasRichTextContent } = await import('../../src/admin-app/src/utils/richText.js');
  const commerceSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/pages/Commerce.jsx', import.meta.url)), 'utf8');
  const activitiesSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/pages/Activities.jsx', import.meta.url)), 'utf8');
  const lazyEditorSource = readFileSync(fileURLToPath(new URL('../../src/admin-app/src/components/LazyRichTextEditor.jsx', import.meta.url)), 'utf8');

  assert.match(commerceSource, /name="fulfillment_type"/);
  assert.match(commerceSource, /watchedFulfillment === 'late_offset'/);
  assert.match(commerceSource, /showLimitRoundPanel/);
  assert.match(commerceSource, /const canCdk = me\?\.isSuperAdmin === true;/);

  // 运行时行为校验：WangEditor 空标签与纯空白被拒绝，有效文字或图片被接受
  assert.equal(hasRichTextContent(''), false);
  assert.equal(hasRichTextContent('<p><br></p>'), false);
  assert.equal(hasRichTextContent('<p>&nbsp;  </p>'), false);
  assert.equal(hasRichTextContent('<p>项目简介内容</p>'), true);
  assert.equal(hasRichTextContent('<p><img src="/assets/uploads/a.webp"></p>'), true);

  // LazyRichTextEditor 正确透传 value / onChange，且公益三字段与反馈回复均通过该受控包装挂载
  assert.match(lazyEditorSource, /export default function LazyRichTextEditor\(\{ value, onChange,/);
  assert.match(lazyEditorSource, /<RichTextEditor value=\{value\} onChange=\{onChange\}/);
  assert.match(activitiesSource, /name="summary"[\s\S]*?<LazyRichTextEditor/);
  assert.match(activitiesSource, /name="rules_text"[\s\S]*?<LazyRichTextEditor/);
  assert.match(activitiesSource, /name="execution_note"[\s\S]*?<LazyRichTextEditor/);
  assert.match(contentOpsSource, /name="reply"><LazyRichTextEditor/);
  assert.doesNotMatch(activitiesSource, /<Form\.Item[^>]*>\s*<Suspense/);
  assert.doesNotMatch(contentOpsSource, /<Form\.Item[^>]*>\s*<Suspense/);
});
