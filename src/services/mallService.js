function toInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  return n;
}

function normalizeStatus(value) {
  const v = value === null || value === undefined ? '' : String(value).trim().toLowerCase();
  if (v === 'on' || v === 'off') return v;
  return 'on';
}

function normalizeFlag(value) {
  if (value === true || value === 1 || value === '1' || value === 'true' || value === 'on') return 1;
  return 0;
}

export function normalizeMallProductInput(body, existing = null) {
  const productId = body?.product_id ? String(body.product_id).trim() : '';
  const productName = body?.product_name ? String(body.product_name).trim() : '';
  const amount = toInt(body?.bob_amount);

  const stockRaw = body?.stock;
  const stock = stockRaw === null || stockRaw === undefined || String(stockRaw).trim() === '' ? null : toInt(stockRaw);

  const sortRaw = body?.sort;
  const sort = sortRaw === null || sortRaw === undefined || String(sortRaw).trim() === '' ? null : toInt(sortRaw);

  const limitRaw = body?.limit_per_user;
  const limitPerUser = limitRaw === null || limitRaw === undefined || String(limitRaw).trim() === '' ? 0 : toInt(limitRaw);

  const status = normalizeStatus(body?.status);
  const cdkEnabled = normalizeFlag(body?.cdk_enabled);
  // 兼容旧版后台客户端：更新已有商品时若未传迟到抵扣字段，保留数据库原配置，避免编辑库存/价格时误关。
  const hasLateEnabled = Boolean(body && Object.prototype.hasOwnProperty.call(body, 'late_offset_enabled') && body.late_offset_enabled !== undefined);
  const hasLateMax = Boolean(body && Object.prototype.hasOwnProperty.call(body, 'late_offset_max_minutes') && body.late_offset_max_minutes !== undefined);
  const lateOffsetEnabled = hasLateEnabled
    ? normalizeFlag(body.late_offset_enabled)
    : (existing ? normalizeFlag(existing.late_offset_enabled) : 0);
  const lateMaxRaw = hasLateMax
    ? body.late_offset_max_minutes
    : (existing ? existing.late_offset_max_minutes : null);
  const lateMaxParsed = lateMaxRaw === null || lateMaxRaw === undefined || String(lateMaxRaw).trim() === ''
    ? null
    : toInt(lateMaxRaw);
  const imageUrl = body?.image_url ? String(body.image_url).trim() : '';
  const remark = body?.remark ? String(body.remark).trim() : '';

  if (!productId) {
    throw new Error('missing product_id');
  }
  if (!productName) {
    throw new Error('missing product_name');
  }
  if (amount === null || amount <= 0) {
    throw new Error('bob_amount must be positive integer');
  }
  if (stock !== null && (stock === null || stock < 0)) {
    throw new Error('invalid stock');
  }
  if (limitPerUser === null || limitPerUser < 0) {
    throw new Error('limit_per_user must be >= 0');
  }
  if (lateOffsetEnabled === 1 && (lateMaxParsed === null || lateMaxParsed < 1 || lateMaxParsed > 240)) {
    throw new Error('late_offset_max_minutes must be 1..240 when late_offset_enabled');
  }
  if (lateOffsetEnabled === 0 && lateMaxParsed !== null && (lateMaxParsed < 1 || lateMaxParsed > 240)) {
    throw new Error('invalid late_offset_max_minutes');
  }

  return {
    product_id: productId,
    product_name: productName,
    bob_amount: amount,
    stock,
    limit_per_user: limitPerUser,
    cdk_enabled: cdkEnabled,
    late_offset_enabled: lateOffsetEnabled,
    late_offset_max_minutes: lateOffsetEnabled === 1 ? lateMaxParsed : null,
    status,
    sort,
    image_url: imageUrl,
    remark,
  };
}
