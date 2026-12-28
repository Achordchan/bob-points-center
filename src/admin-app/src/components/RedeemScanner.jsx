import { useCallback, useEffect, useRef, useState } from 'react';
import { CameraOutlined, CopyOutlined, FormOutlined, QrcodeOutlined, StopOutlined, UploadOutlined } from '@ant-design/icons';
import { App, Button, Card, Grid, Input, Space, Typography, Upload } from 'antd';
import jsQR from 'jsqr';
import { translateErrorMessage } from '../api.js';
import { initDingtalkJsapi, isDingtalkClient } from '../utils/dingtalkJsapi.js';

const { useBreakpoint } = Grid;
let barcodeDetector = null;

function normalizeEncoded(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    return url.searchParams.get('encoded') || url.searchParams.get('code') || text;
  } catch {
    return text;
  }
}

function isPermissionDeniedOrTimeout(error) {
  const lower = `${error?.name || ''} ${error?.message || ''} ${error || ''}`.trim().toLowerCase();
  return lower.includes('notallowederror')
    || lower.includes('permission denied')
    || lower.includes('permission dismissed')
    || lower.includes('授权超时');
}

function formatBrowserPermissionError(error, actionText) {
  const lower = `${error?.name || ''} ${error?.message || ''} ${error || ''}`.trim().toLowerCase();
  if (lower.includes('notallowederror') || lower.includes('permission denied') || lower.includes('permission dismissed')) {
    return `${actionText}权限未开启，请在浏览器地址栏允许后重试。`;
  }
  if (lower.includes('notfounderror') || lower.includes('no camera') || lower.includes('not found')) {
    return '没有检测到可用摄像头，请检查设备后重试。';
  }
  if (lower.includes('notreadableerror') || lower.includes('could not start')) {
    return '摄像头被其他应用占用，请关闭占用程序后重试。';
  }
  return translateErrorMessage(error?.message || error) || '操作失败';
}

async function tryDingtalkScan() {
  if (!isDingtalkClient()) return { attempted: false, value: '' };
  try {
    const { dd } = await initDingtalkJsapi(['biz.util.scan']);
    if (!dd?.biz?.util?.scan) return { attempted: false, value: '' };
    const value = await new Promise((resolve) => {
      let settled = false;
      let hasLeftPage = false;
      let timer = 0;
      const cleanup = () => {
        window.clearTimeout(timer);
        window.removeEventListener('blur', markLeftPage);
        window.removeEventListener('focus', finishAfterReturn);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
      const finish = (next = '') => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(normalizeEncoded(next));
      };
      const markLeftPage = () => {
        hasLeftPage = true;
      };
      const finishAfterReturn = () => {
        if (!hasLeftPage) return;
        window.setTimeout(() => finish(''), 250);
      };
      const handleVisibilityChange = () => {
        if (document.hidden) {
          markLeftPage();
          return;
        }
        finishAfterReturn();
      };

      timer = window.setTimeout(() => finish(''), 30000);
      window.addEventListener('blur', markLeftPage);
      window.addEventListener('focus', finishAfterReturn);
      document.addEventListener('visibilitychange', handleVisibilityChange);
      dd.biz.util.scan({
        type: 'qrCode',
        onSuccess: (data) => finish(data?.text || data?.resultStr || ''),
        onFail: () => finish(''),
        onCancel: () => finish(''),
      });
    });
    return { attempted: true, value };
  } catch {
    return { attempted: false, value: '' };
  }
}

async function getCameraStreamWithTimeout(constraints, timeoutMs = 30000) {
  let timedOut = false;
  let timer = 0;
  const request = navigator.mediaDevices.getUserMedia(constraints)
    .then((stream) => {
      if (timedOut) {
        stream.getTracks().forEach((track) => track.stop());
        return null;
      }
      return stream;
    })
    .catch((err) => {
      if (timedOut) return null;
      throw err;
    });
  const timeout = new Promise((resolve) => {
    timer = window.setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, timeoutMs);
  });
  try {
    const stream = await Promise.race([request, timeout]);
    if (!stream) throw new Error('摄像头授权超时，请重新点击扫码');
    return stream;
  } finally {
    window.clearTimeout(timer);
  }
}

async function createDetector() {
  if (typeof window.BarcodeDetector !== 'function') return null;
  if (!barcodeDetector) barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
  return barcodeDetector;
}

function getSourceSize(source) {
  if (source?.videoWidth && source?.videoHeight) return { width: source.videoWidth, height: source.videoHeight };
  if (source?.naturalWidth && source?.naturalHeight) return { width: source.naturalWidth, height: source.naturalHeight };
  if (source?.width && source?.height) return { width: source.width, height: source.height };
  return { width: 0, height: 0 };
}

function detectWithCanvas(source) {
  const { width, height } = getSourceSize(source);
  if (!width || !height) throw new Error('二维码图片读取失败');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('当前浏览器无法读取二维码图片');
  ctx.drawImage(source, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);
  const code = jsQR(imageData.data, width, height, { inversionAttempts: 'attemptBoth' });
  const raw = code?.data || '';
  if (!raw) throw new Error('未识别到二维码');
  return normalizeEncoded(raw);
}

async function detectFromImageSource(source) {
  const detector = await createDetector();
  if (detector) {
    try {
      const codes = await detector.detect(source);
      const raw = codes?.[0]?.rawValue || '';
      if (raw) return normalizeEncoded(raw);
    } catch {
      // 继续使用 canvas + jsQR 兜底，兼容钉钉内置浏览器。
    }
  }
  return detectWithCanvas(source);
}

async function detectFromFile(file) {
  if (typeof window.createImageBitmap === 'function') {
    const bitmap = await window.createImageBitmap(file);
    try {
      return await detectFromImageSource(bitmap);
    } finally {
      bitmap.close?.();
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = document.createElement('img');
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('二维码图片读取失败'));
      el.src = url;
    });
    return await detectFromImageSource(img);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function RedeemScanner({ encoded, onEncodedChange, active = true, disabled = false }) {
  const { message } = App.useApp();
  const screens = useBreakpoint();
  const isMobile = screens.md === false;
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(0);
  const scanningRef = useRef(false);
  const busyFrameRef = useRef(false);
  const opGenRef = useRef(0);
  const activeCameraGenRef = useRef(0);
  const activeRef = useRef(active);
  const disabledRef = useRef(disabled);
  const mountedRef = useRef(true);
  const [scanning, setScanning] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  activeRef.current = active;
  disabledRef.current = disabled;

  const stopCamera = useCallback((invalidateOp = true) => {
    if (invalidateOp) {
      opGenRef.current += 1;
      if (mountedRef.current) setDetecting(false);
    }
    scanningRef.current = false;
    busyFrameRef.current = false;
    if (mountedRef.current) setScanning(false);
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCamera();
    };
  }, [stopCamera]);

  useEffect(() => {
    if (!active || disabled) stopCamera();
  }, [active, disabled, stopCamera]);

  const applyDetected = useCallback((raw, successMsg = '二维码识别成功') => {
    if (disabledRef.current) return false;
    const next = normalizeEncoded(raw);
    if (!next) return false;
    onEncodedChange(next);
    message.success(successMsg);
    return true;
  }, [message, onEncodedChange]);

  const scanFrame = useCallback(async (gen) => {
    if (!scanningRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return;
    const video = videoRef.current;
    if (video && video.readyState >= 2 && video.videoWidth > 0 && !busyFrameRef.current) {
      busyFrameRef.current = true;
      try {
        const value = await detectFromImageSource(video);
        if (!scanningRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) {
          return;
        }
        if (value) {
          stopCamera();
          applyDetected(value);
          return;
        }
      } catch (err) {
        if (!scanningRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) {
          return;
        }
        const msg = String(err?.message || '');
        if (msg.includes('不支持二维码识别') || msg.includes('无法读取二维码')) {
          stopCamera();
          message.warning(msg);
          return;
        }
        // 连续扫码中，当前帧没有二维码时继续下一帧。
      } finally {
        if (gen === opGenRef.current) {
          busyFrameRef.current = false;
        }
      }
    }
    if (scanningRef.current && gen === opGenRef.current && activeRef.current && !disabledRef.current) {
      rafRef.current = window.requestAnimationFrame(() => { scanFrame(gen); });
    }
  }, [applyDetected, message, stopCamera]);

  useEffect(() => {
    if (!scanning) return undefined;
    const video = videoRef.current;
    const stream = streamRef.current;
    const gen = activeCameraGenRef.current;
    if (!video || !stream || gen !== opGenRef.current || !activeRef.current || disabledRef.current) {
      stopCamera();
      return undefined;
    }
    video.srcObject = stream;
    Promise.resolve(video.play())
      .then(() => {
        if (!mountedRef.current || !scanningRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) {
          return;
        }
        setDetecting(false);
        rafRef.current = window.requestAnimationFrame(() => { scanFrame(gen); });
      })
      .catch((err) => {
        if (gen === opGenRef.current) {
          stopCamera();
          message.warning(formatBrowserPermissionError(err, '摄像头'));
        }
      });
    return undefined;
  }, [message, scanFrame, scanning, stopCamera]);

  const startCameraScan = async () => {
    if (detecting || disabledRef.current || !activeRef.current) return;
    stopCamera();
    if (encoded.trim()) onEncodedChange('');
    const gen = ++opGenRef.current;
    let startedCamera = false;
    setDetecting(true);
    try {
      const ddResult = await tryDingtalkScan();
      if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return;
      if (ddResult.attempted) {
        if (ddResult.value) applyDetected(ddResult.value);
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        message.warning('当前浏览器不支持摄像头扫码，请上传二维码图片');
        return;
      }
      let stream = null;
      try {
        stream = await getCameraStreamWithTimeout({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
      } catch (firstErr) {
        if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return;
        if (isPermissionDeniedOrTimeout(firstErr)) throw firstErr;
        stream = await getCameraStreamWithTimeout({ video: true, audio: false });
      }
      if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) {
        stream?.getTracks().forEach((track) => track.stop());
        return;
      }
      activeCameraGenRef.current = gen;
      streamRef.current = stream;
      scanningRef.current = true;
      startedCamera = true;
      setScanning(true);
    } catch (err) {
      if (gen === opGenRef.current) {
        stopCamera();
        message.warning(formatBrowserPermissionError(err, '摄像头'));
      }
    } finally {
      if (!startedCamera && mountedRef.current && gen === opGenRef.current) {
        setDetecting(false);
      }
    }
  };

  const handleFile = useCallback(async (file) => {
    if (disabledRef.current || !activeRef.current) return false;
    stopCamera();
    onEncodedChange('');
    const gen = ++opGenRef.current;
    setDetecting(true);
    try {
      const value = await detectFromFile(file);
      if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return false;
      applyDetected(value, '二维码图片识别成功');
    } catch (err) {
      if (mountedRef.current && gen === opGenRef.current && activeRef.current) {
        message.warning(err.message || '未识别到二维码');
      }
    } finally {
      if (mountedRef.current && gen === opGenRef.current) setDetecting(false);
    }
    return false;
  }, [applyDetected, message, onEncodedChange, stopCamera]);

  const readClipboard = async () => {
    if (detecting || disabledRef.current || !activeRef.current) return;
    if (!navigator.clipboard?.read) {
      message.warning('请直接按 Ctrl/Cmd + V 粘贴二维码截图');
      return;
    }
    stopCamera();
    onEncodedChange('');
    const gen = ++opGenRef.current;
    setDetecting(true);
    try {
      const items = await navigator.clipboard.read();
      if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return;
      for (const item of items) {
        const imageType = item.types.find((type) => type.startsWith('image/'));
        if (imageType) {
          const blob = await item.getType(imageType);
          if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return;
          const decoded = await detectFromFile(blob);
          if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return;
          applyDetected(decoded, '已识别剪贴板二维码');
          return;
        }
        if (item.types.includes('text/plain')) {
          const textBlob = await item.getType('text/plain');
          const text = await textBlob.text();
          if (!mountedRef.current || gen !== opGenRef.current || !activeRef.current || disabledRef.current) return;
          if (applyDetected(text, '已读取核销码')) return;
        }
      }
      if (mountedRef.current && gen === opGenRef.current) {
        message.warning('剪贴板中没有二维码图片或核销码');
      }
    } catch (err) {
      if (mountedRef.current && gen === opGenRef.current && activeRef.current) {
        message.warning(formatBrowserPermissionError(err, '剪贴板'));
      }
    } finally {
      if (mountedRef.current && gen === opGenRef.current) setDetecting(false);
    }
  };

  // 页面级全局粘贴：仅在核销台激活且未处于核销提交锁定时生效，避免切走 Tab 后误截获粘贴。
  useEffect(() => {
    if (!active || disabled) return undefined;
    const onGlobalPaste = async (event) => {
      if (disabledRef.current || !activeRef.current) return;
      const target = event.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      const items = Array.from(event.clipboardData?.items || []);
      const imageItem = items.find((item) => item.type.startsWith('image/'));
      const file = imageItem?.getAsFile();
      if (file) {
        event.preventDefault();
        await handleFile(file);
        return;
      }
      const text = event.clipboardData?.getData('text/plain');
      if (text && text.trim().length >= 16) {
        event.preventDefault();
        stopCamera();
        applyDetected(text, '已粘贴核销码');
      }
    };
    window.addEventListener('paste', onGlobalPaste);
    return () => window.removeEventListener('paste', onGlobalPaste);
  }, [active, applyDetected, disabled, handleFile, stopCamera]);

  const handleDrop = async (event) => {
    event.preventDefault();
    setDragActive(false);
    if (disabledRef.current) return;
    const file = event.dataTransfer?.files?.[0];
    if (file && file.type.startsWith('image/')) {
      await handleFile(file);
    }
  };

  const hasEncoded = Boolean(encoded.trim());

  return (
    <Card className="redeem-desk-scanner">
      {scanning ? (
        <div className="redeem-camera-active">
          <div className="redeem-camera-frame">
            <video ref={videoRef} className="redeem-camera-video" muted playsInline />
            <div className="redeem-camera-reticle" aria-hidden="true" />
          </div>
          <Button block size="large" icon={<StopOutlined />} onClick={stopCamera}>停止扫码</Button>
        </div>
      ) : (
        <div
          className={`redeem-scan-stage${dragActive ? ' is-drag' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
        >
          <div className="redeem-scan-emblem" aria-hidden="true"><QrcodeOutlined /></div>
          <div className="redeem-scan-title">扫码或传图核销</div>
          <Button
            type="primary"
            size="large"
            block
            icon={<CameraOutlined />}
            loading={detecting}
            disabled={disabled}
            onClick={startCameraScan}
            className="redeem-scan-primary"
          >
            {hasEncoded ? '重新扫码' : '开启扫码'}
          </Button>
          <div className="redeem-scan-secondary">
            <Upload accept="image/*" showUploadList={false} disabled={disabled || detecting} beforeUpload={handleFile}>
              <Button block icon={<UploadOutlined />} loading={detecting} disabled={disabled}>
                {isMobile ? '从相册选图' : '上传二维码'}
              </Button>
            </Upload>
            {!isMobile && (
              <Button block icon={<CopyOutlined />} loading={detecting} disabled={disabled} onClick={readClipboard}>
                粘贴截图
              </Button>
            )}
          </div>
          {!isMobile && (
            <Typography.Text type="secondary" className="redeem-scan-shortcut">
              可直接拖入二维码图片，或按 Ctrl / ⌘ + V 粘贴
            </Typography.Text>
          )}
        </div>
      )}

      <div className="redeem-manual-footer">
        <Button
          type="link"
          size="small"
          icon={<FormOutlined />}
          onClick={() => setManualOpen((v) => !v)}
          style={{ paddingInline: 0 }}
        >
          {manualOpen ? '收起手动输入' : '手动输入核销码'}
        </Button>
        {manualOpen && (
          <div style={{ marginTop: 8 }}>
            <Input.TextArea
              value={encoded}
              disabled={disabled}
              onChange={(event) => {
                stopCamera();
                onEncodedChange(event.target.value);
              }}
              placeholder="粘贴核销码后自动识别"
              rows={2}
              allowClear
            />
          </div>
        )}
      </div>
    </Card>
  );
}
