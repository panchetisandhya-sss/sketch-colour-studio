import React, { useState, useRef, useEffect, useCallback } from 'react';
import { Capacitor } from '@capacitor/core';
import { Camera as DeviceCamera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  Pencil, PenTool, Brush, PaintBucket, Eraser, Pipette, Minus, Square, Circle,
  Hand, Undo2, Redo2, ZoomIn, ZoomOut, RotateCcw, Sun, Moon, Save, FolderOpen,
  Download, Upload, Camera, Layers, Sparkles, Palette, Sliders, Eye, EyeOff,
  Lock, Unlock, Trash2, Copy, Plus, X, Check, Image as ImageIcon, ClipboardPaste,
  Maximize2, ChevronRight, ChevronLeft
} from 'lucide-react';

// --- Types & Interfaces ---
type ToolId =
  | 'pencil' | 'pen' | 'brush' | 'bucket' | 'eraser'
  | 'eyedropper' | 'line' | 'rect' | 'circle' | 'hand';

type LayerId = 'reference' | 'fill' | 'sketch' | 'outline';

type SketchMode =
  | 'pencil' | 'lineart' | 'cartoon' | 'detailed' | 'bw' | 'colouring';

interface LayerState {
  id: LayerId;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number; // 0..100
}

interface SketchSettings {
  mode: SketchMode;
  sensitivity: number;   // 1..100
  thickness: number;     // 0..4 dilation passes
  contrast: number;      // -50..100
  brightness: number;    // -50..50
  smoothness: number;    // 0..5 blur radius
  detail: number;        // 1..100
  removeBg: boolean;
}

interface HistoryEntry {
  layerId: LayerId;
  dataUrl: string;
}

interface ProjectData {
  id: string;
  name: string;
  width: number;
  height: number;
  updatedAt: number;
  layers: LayerState[];
  sketchSettings: SketchSettings;
  layerImages: Record<LayerId, string>;
}

const DEFAULT_LAYERS: LayerState[] = [
  { id: 'reference', name: 'Original Image', visible: false, locked: true, opacity: 35 },
  { id: 'fill', name: 'Colour Fills', visible: true, locked: false, opacity: 100 },
  { id: 'sketch', name: 'User Sketches', visible: true, locked: false, opacity: 100 },
  { id: 'outline', name: 'Generated Outlines', visible: true, locked: false, opacity: 100 },
];

const DEFAULT_SKETCH_SETTINGS: SketchSettings = {
  mode: 'colouring',
  sensitivity: 35,
  thickness: 1,
  contrast: 20,
  brightness: 0,
  smoothness: 1,
  detail: 60,
  removeBg: true,
};

const BASIC_PALETTE = [
  '#000000', '#374151', '#6b7280', '#9ca3af', '#d1d5db', '#ffffff',
  '#ef4444', '#f97316', '#f59e0b', '#eab308', '#84cc16', '#22c55e',
  '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9', '#3b82f6', '#6366f1',
  '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f43f5e', '#78350f',
];

const STORAGE_KEY = 'sketch_colour_studio_projects_v1';

// --- Color Helpers ---
function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map(c => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b]
    .map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
    .join('');
}

// --- Real Pixel-Level Image Processing ---
function applyBoxBlur(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  if (radius <= 0) return new Float32Array(src);
  const tmp = new Float32Array(src.length);
  const dst = new Float32Array(src.length);
  const r = Math.max(1, Math.round(radius));

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const rowOffset = y * w;
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let count = 0;
      for (let kx = -r; kx <= r; kx++) {
        const nx = x + kx;
        if (nx >= 0 && nx < w) {
          sum += src[rowOffset + nx];
          count++;
        }
      }
      tmp[rowOffset + x] = sum / count;
    }
  }
  // Vertical pass
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let count = 0;
      for (let ky = -r; ky <= r; ky++) {
        const ny = y + ky;
        if (ny >= 0 && ny < h) {
          sum += tmp[ny * w + x];
          count++;
        }
      }
      dst[y * w + x] = sum / count;
    }
  }
  return dst;
}

function dilateDarkPixels(gray: Uint8ClampedArray, w: number, h: number, passes: number): Uint8ClampedArray {
  let curr = new Uint8ClampedArray(gray);
  for (let p = 0; p < passes; p++) {
    const next = new Uint8ClampedArray(curr);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        let minVal = curr[idx];
        if (curr[idx - 1] < minVal) minVal = curr[idx - 1];
        if (curr[idx + 1] < minVal) minVal = curr[idx + 1];
        if (curr[idx - w] < minVal) minVal = curr[idx - w];
        if (curr[idx + w] < minVal) minVal = curr[idx + w];
        next[idx] = minVal;
      }
    }
    curr = next;
  }
  return curr;
}

function generateSketchImageData(srcData: ImageData, settings: SketchSettings): ImageData {
  const { width: w, height: h, data } = srcData;
  const total = w * h;
  const gray = new Float32Array(total);

  const contrastFactor = (259 * (settings.contrast + 255)) / (255 * (259 - settings.contrast));
  const brightOffset = settings.brightness * 2.55;

  // 1. Grayscale + brightness/contrast
  for (let i = 0; i < total; i++) {
    const p = i * 4;
    let luma = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    luma = contrastFactor * (luma + brightOffset - 128) + 128;
    gray[i] = Math.max(0, Math.min(255, luma));
  }

  // 2. Smoothing
  const smooth = settings.smoothness > 0 ? applyBoxBlur(gray, w, h, settings.smoothness) : gray;
  let outGray: Uint8ClampedArray<ArrayBufferLike> = new Uint8ClampedArray(total);

  // Edge threshold mapped from sensitivity (higher sensitivity = lower threshold)
  const threshold = Math.max(12, 160 - settings.sensitivity * 1.45);
  const detailBoost = 0.5 + settings.detail / 100;

  if (settings.mode === 'pencil') {
    // Invert + blur + color dodge blend
    const inv = new Float32Array(total);
    for (let i = 0; i < total; i++) inv[i] = 255 - smooth[i];
    const blurInv = applyBoxBlur(inv, w, h, Math.max(2, Math.round(settings.smoothness + 3)));
    for (let i = 0; i < total; i++) {
      const base = smooth[i];
      const blend = blurInv[i];
      const dodge = blend >= 255 ? 255 : Math.min(255, (base * 255) / Math.max(1, 255 - blend));
      const val = dodge < 240 ? Math.max(0, dodge - (100 - settings.sensitivity) * 0.4) : 255;
      outGray[i] = val;
    }
  } else if (settings.mode === 'bw') {
    // Adaptive local thresholding
    const localMean = applyBoxBlur(smooth, w, h, Math.max(3, Math.round(6 - settings.detail / 25)));
    const bias = Math.max(2, 22 - settings.sensitivity * 0.18);
    for (let i = 0; i < total; i++) {
      outGray[i] = smooth[i] < localMean[i] - bias ? 0 : 255;
    }
  } else {
    // Sobel edge detection for lineart, cartoon, detailed, colouring
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const tl = smooth[i - w - 1], t = smooth[i - w], tr = smooth[i - w + 1];
        const l = smooth[i - 1],                         r = smooth[i + 1];
        const bl = smooth[i + w - 1], b = smooth[i + w], br = smooth[i + w + 1];

        const gx = -tl - 2 * l - bl + tr + 2 * r + br;
        const gy = -tl - 2 * t - tr + bl + 2 * b + br;
        const mag = Math.sqrt(gx * gx + gy * gy) * detailBoost;

        if (settings.mode === 'detailed') {
          outGray[i] = mag > threshold * 0.65 ? Math.max(0, 255 - mag * 1.8) : 255;
        } else if (settings.mode === 'cartoon') {
          const poster = Math.round(smooth[i] / 64) * 64;
          outGray[i] = mag > threshold * 0.9 ? 0 : poster > 140 ? 255 : Math.min(255, poster + 80);
        } else {
          // lineart & colouring
          outGray[i] = mag > threshold ? 0 : 255;
        }
      }
    }
    // Fill borders white
    for (let x = 0; x < w; x++) {
      outGray[x] = 255;
      outGray[(h - 1) * w + x] = 255;
    }
    for (let y = 0; y < h; y++) {
      outGray[y * w] = 255;
      outGray[y * w + (w - 1)] = 255;
    }
  }

  // 3. Morphological dilation for line thickness
  const extraPass = settings.mode === 'colouring' ? Math.max(1, settings.thickness) : settings.thickness;
  if (extraPass > 0) {
    outGray = dilateDarkPixels(outGray, w, h, Math.min(4, extraPass));
  }

  // 4. Write RGBA (optional background removal)
  const out = new ImageData(w, h);
  for (let i = 0; i < total; i++) {
    const v = outGray[i];
    const p = i * 4;
    if (settings.removeBg && v > 225) {
      out.data[p] = 255;
      out.data[p + 1] = 255;
      out.data[p + 2] = 255;
      out.data[p + 3] = 0;
    } else {
      out.data[p] = v;
      out.data[p + 1] = v;
      out.data[p + 2] = v;
      out.data[p + 3] = settings.removeBg ? Math.min(255, Math.round((255 - v) * 1.4)) : 255;
    }
  }
  return out;
}

// --- Boundary-Aware Scanline Flood Fill ---
function floodFillWithBoundary(
  targetCtx: CanvasRenderingContext2D,
  outlineCtx: CanvasRenderingContext2D | null,
  startX: number,
  startY: number,
  fillHex: string,
  tolerance: number,
  opacity: number
) {
  const w = targetCtx.canvas.width;
  const h = targetCtx.canvas.height;
  const sx = Math.floor(startX);
  const sy = Math.floor(startY);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;

  const targetImg = targetCtx.getImageData(0, 0, w, h);
  const targetData = targetImg.data;
  const outlineData = outlineCtx ? outlineCtx.getImageData(0, 0, w, h).data : null;

  const [fr, fg, fb] = hexToRgb(fillHex);
  const fa = Math.round(opacity * 255);

  const startIdx = (sy * w + sx) * 4;
  const sr = targetData[startIdx];
  const sg = targetData[startIdx + 1];
  const sb = targetData[startIdx + 2];
  const sa = targetData[startIdx + 3];

  // Do not fill if clicking directly on a solid dark outline
  const isOutlineBarrier = (idx: number) => {
    if (!outlineData) return false;
    const oa = outlineData[idx + 3];
    if (oa < 110) return false;
    const luma = 0.299 * outlineData[idx] + 0.587 * outlineData[idx + 1] + 0.114 * outlineData[idx + 2];
    return luma < 140;
  };

  if (isOutlineBarrier(startIdx)) return;

  const colorMatch = (idx: number) => {
    if (isOutlineBarrier(idx)) return false;
    const dr = Math.abs(targetData[idx] - sr);
    const dg = Math.abs(targetData[idx + 1] - sg);
    const db = Math.abs(targetData[idx + 2] - sb);
    const da = Math.abs(targetData[idx + 3] - sa);
    return dr <= tolerance && dg <= tolerance && db <= tolerance && da <= Math.max(tolerance, 35);
  };

  const visited = new Uint8Array(w * h);
  const stack: [number, number][] = [[sx, sy]];

  while (stack.length > 0) {
    let [x, y] = stack.pop()!;
    let currentIdx = (y * w + x) * 4;
    while (x >= 0 && !visited[y * w + x] && colorMatch(currentIdx)) {
      x--;
      currentIdx -= 4;
    }
    x++;
    currentIdx += 4;

    let spanAbove = false;
    let spanBelow = false;

    while (x < w && !visited[y * w + x] && colorMatch(currentIdx)) {
      visited[y * w + x] = 1;
      targetData[currentIdx] = fr;
      targetData[currentIdx + 1] = fg;
      targetData[currentIdx + 2] = fb;
      targetData[currentIdx + 3] = fa;

      if (y > 0) {
        const upIdx = currentIdx - w * 4;
        const matchUp = !visited[(y - 1) * w + x] && colorMatch(upIdx);
        if (matchUp && !spanAbove) {
          stack.push([x, y - 1]);
          spanAbove = true;
        } else if (!matchUp && spanAbove) {
          spanAbove = false;
        }
      }
      if (y < h - 1) {
        const downIdx = currentIdx + w * 4;
        const matchDown = !visited[(y + 1) * w + x] && colorMatch(downIdx);
        if (matchDown && !spanBelow) {
          stack.push([x, y + 1]);
          spanBelow = true;
        } else if (!matchDown && spanBelow) {
          spanBelow = false;
        }
      }
      x++;
      currentIdx += 4;
    }
  }
  targetCtx.putImageData(targetImg, 0, 0);
}

// --- Sample Vector Artwork for Instant Demo ---
function createSampleImageDataUrl(): string {
  const c = document.createElement('canvas');
  c.width = 800;
  c.height = 600;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 800, 600);
  // Sun
  ctx.fillStyle = '#fbbf24';
  ctx.beginPath();
  ctx.arc(620, 140, 65, 0, Math.PI * 2);
  ctx.fill();
  // Mountains
  ctx.fillStyle = '#64748b';
  ctx.beginPath();
  ctx.moveTo(0, 440);
  ctx.lineTo(240, 210);
  ctx.lineTo(460, 440);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#475569';
  ctx.beginPath();
  ctx.moveTo(280, 440);
  ctx.lineTo(540, 190);
  ctx.lineTo(800, 440);
  ctx.closePath();
  ctx.fill();
  // Rolling hill
  ctx.fillStyle = '#22c55e';
  ctx.fillRect(0, 420, 800, 180);
  // House
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(300, 320, 190, 150);
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 4;
  ctx.strokeRect(300, 320, 190, 150);
  ctx.fillStyle = '#ef4444';
  ctx.beginPath();
  ctx.moveTo(270, 320);
  ctx.lineTo(395, 220);
  ctx.lineTo(520, 320);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  // Door & windows
  ctx.fillStyle = '#78350f';
  ctx.fillRect(370, 385, 50, 85);
  ctx.fillStyle = '#38bdf8';
  ctx.fillRect(320, 345, 38, 38);
  ctx.fillRect(432, 345, 38, 38);
  // Tree
  ctx.fillStyle = '#78350f';
  ctx.fillRect(140, 355, 28, 95);
  ctx.fillStyle = '#15803d';
  ctx.beginPath();
  ctx.arc(154, 320, 58, 0, Math.PI * 2);
  ctx.fill();
  return c.toDataURL('image/png');
}

export default function App() {
  // --- Studio & UI State ---
  const [darkMode, setDarkMode] = useState(true);
  const [showWelcome, setShowWelcome] = useState(true);
  const [projectId, setProjectId] = useState<string>(() => 'proj_' + Date.now());
  const [projectName, setProjectName] = useState('Untitled Artwork');
  const [editingName, setEditingName] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ width: 900, height: 675 });

  // Navigation panels
  const [rightTab, setRightTab] = useState<'layers' | 'outline' | 'color' | 'settings'>('outline');
  const [rightOpen, setRightOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [showProjectsModal, setShowProjectsModal] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [exportFormat, setExportFormat] = useState<'png' | 'jpg'>('png');
  const [exportScale, setExportScale] = useState<1 | 2>(1);
  const [toast, setToast] = useState<string | null>(null);

  // Canvas viewport transform
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDraggingCanvas, setIsDraggingCanvas] = useState(false);

  // Drawing tools & colours
  const [activeTool, setActiveTool] = useState<ToolId>('bucket');
  const [brushSize, setBrushSize] = useState(10);
  const [brushOpacity, setBrushOpacity] = useState(100);
  const [fillTolerance, setFillTolerance] = useState(32);
  const [color, setColor] = useState('#3b82f6');
  const [recentColors, setRecentColors] = useState<string[]>(['#3b82f6', '#ef4444', '#22c55e', '#f59e0b', '#000000']);

  // Layers & Sketch Settings
  const [layers, setLayers] = useState<LayerState[]>(DEFAULT_LAYERS);
  const [activeLayerId, setActiveLayerId] = useState<LayerId>('fill');
  const [sketchSettings, setSketchSettings] = useState<SketchSettings>(DEFAULT_SKETCH_SETTINGS);
  const [hasSourceImage, setHasSourceImage] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  // Undo / Redo & Projects
  const [undoStack, setUndoStack] = useState<HistoryEntry[]>([]);
  const [redoStack, setRedoStack] = useState<HistoryEntry[]>([]);
  const [savedProjects, setSavedProjects] = useState<ProjectData[]>([]);

  // Refs
  const canvasRefs = useRef<Record<LayerId, HTMLCanvasElement | null>>({
    reference: null, fill: null, sketch: null, outline: null
  });
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sourceImageRef = useRef<HTMLImageElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const isDrawingRef = useRef(false);
  const startPtRef = useRef({ x: 0, y: 0 });
  const lastPtRef = useRef({ x: 0, y: 0 });
  const panStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0 });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(prev => (prev === msg ? null : prev)), 2600);
  }, []);

  // Load saved projects from localStorage
  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) setSavedProjects(JSON.parse(raw));
    } catch { /* ignore */ }
  }, []);

  const addRecentColor = useCallback((hex: string) => {
    setRecentColors(prev => [hex, ...prev.filter(c => c.toLowerCase() !== hex.toLowerCase())].slice(0, 12));
  }, []);

  // Snapshot active layer for Undo
  const pushUndoSnapshot = useCallback((layerId: LayerId) => {
    const canvas = canvasRefs.current[layerId];
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    setUndoStack(prev => [...prev.slice(-24), { layerId, dataUrl }]);
    setRedoStack([]);
  }, []);

  const restoreLayerFromDataUrl = useCallback((layerId: LayerId, dataUrl: string) => {
    const canvas = canvasRefs.current[layerId];
    if (!canvas) return;
    const ctx = canvas.getContext('2d')!;
    const img = new Image();
    img.onload = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    };
    img.src = dataUrl;
  }, []);

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) return;
    const last = undoStack[undoStack.length - 1];
    const canvas = canvasRefs.current[last.layerId];
    if (canvas) {
      setRedoStack(prev => [...prev, { layerId: last.layerId, dataUrl: canvas.toDataURL('image/png') }]);
    }
    setUndoStack(prev => prev.slice(0, -1));
    restoreLayerFromDataUrl(last.layerId, last.dataUrl);
  }, [undoStack, restoreLayerFromDataUrl]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const last = redoStack[redoStack.length - 1];
    const canvas = canvasRefs.current[last.layerId];
    if (canvas) {
      setUndoStack(prev => [...prev, { layerId: last.layerId, dataUrl: canvas.toDataURL('image/png') }]);
    }
    setRedoStack(prev => prev.slice(0, -1));
    restoreLayerFromDataUrl(last.layerId, last.dataUrl);
  }, [redoStack, restoreLayerFromDataUrl]);

  // Clear all canvases
  const clearAllCanvases = useCallback(() => {
    (['reference', 'fill', 'sketch', 'outline'] as LayerId[]).forEach(id => {
      const c = canvasRefs.current[id];
      if (c) c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
    });
  }, []);

  // Process uploaded image into Outline Layer
  const runSketchGenerator = useCallback((settings: SketchSettings) => {
    const img = sourceImageRef.current;
    const outlineCanvas = canvasRefs.current.outline;
    if (!img || !outlineCanvas) return;

    setIsProcessing(true);
    requestAnimationFrame(() => {
      try {
        const w = canvasSize.width;
        const h = canvasSize.height;
        const off = document.createElement('canvas');
        off.width = w;
        off.height = h;
        const offCtx = off.getContext('2d')!;
        offCtx.fillStyle = '#ffffff';
        offCtx.fillRect(0, 0, w, h);

        // Fit image preserving aspect ratio
        const scale = Math.min(w / img.width, h / img.height);
        const dw = img.width * scale;
        const dh = img.height * scale;
        const dx = (w - dw) / 2;
        const dy = (h - dh) / 2;
        offCtx.drawImage(img, dx, dy, dw, dh);

        const srcData = offCtx.getImageData(0, 0, w, h);
        const resultData = generateSketchImageData(srcData, settings);
        const outCtx = outlineCanvas.getContext('2d')!;
        outCtx.putImageData(resultData, 0, 0);
        showToast('Outline generated!');
      } catch {
        showToast('Failed to generate outline');
      } finally {
        setIsProcessing(false);
      }
    });
  }, [canvasSize, showToast]);

  // Load image from DataURL or File
  const loadImageIntoStudio = useCallback((src: string, name?: string) => {
    const img = new Image();
    img.onload = () => {
      sourceImageRef.current = img;
      setHasSourceImage(true);
      setShowWelcome(false);
      if (name) setProjectName(name.replace(/\.[^/.]+$/, ''));

      // Draw to reference layer
      const refCanvas = canvasRefs.current.reference;
      if (refCanvas) {
        const ctx = refCanvas.getContext('2d')!;
        ctx.clearRect(0, 0, refCanvas.width, refCanvas.height);
        const scale = Math.min(refCanvas.width / img.width, refCanvas.height / img.height);
        const dw = img.width * scale;
        const dh = img.height * scale;
        ctx.drawImage(img, (refCanvas.width - dw) / 2, (refCanvas.height - dh) / 2, dw, dh);
      }

      // Generate outline automatically
      runSketchGenerator(sketchSettings);
      setActiveLayerId('fill');
      setLayers(prev => prev.map(l =>
        l.id === 'outline' ? { ...l, visible: true, opacity: 100 } :
        l.id === 'reference' ? { ...l, visible: false, opacity: 35 } : l
      ));
    };
    img.src = src;
  }, [runSketchGenerator, sketchSettings]);

  const handleFileSelected = useCallback((file: File | undefined) => {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') loadImageIntoStudio(reader.result, file.name);
    };
    reader.onerror = () => showToast('Unable to read the selected image');
    reader.readAsDataURL(file);
  }, [loadImageIntoStudio, showToast]);

  const handleNativeImageImport = useCallback(async (source: CameraSource) => {
    try {
      const photo = await DeviceCamera.getPhoto({
        quality: 90,
        allowEditing: false,
        resultType: CameraResultType.DataUrl,
        source,
      });
      if (photo.dataUrl) {
        loadImageIntoStudio(photo.dataUrl, source === CameraSource.Camera ? 'Camera Photo' : 'Imported Photo');
      } else if (photo.webPath) {
        loadImageIntoStudio(photo.webPath, source === CameraSource.Camera ? 'Camera Photo' : 'Imported Photo');
      } else {
        showToast('The selected photo could not be loaded');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/cancel/i.test(message)) showToast(`Unable to open photo: ${message}`);
    }
  }, [loadImageIntoStudio, showToast]);

  const openImagePicker = () => {
    if (Capacitor.isNativePlatform()) {
      void handleNativeImageImport(CameraSource.Photos);
    } else {
      fileInputRef.current?.click();
    }
  };

  const openCamera = () => {
    if (Capacitor.isNativePlatform()) {
      void handleNativeImageImport(CameraSource.Camera);
    } else {
      cameraInputRef.current?.click();
    }
  };

  // Clipboard paste (Ctrl+V / Cmd+V)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/')) {
          const file = items[i].getAsFile();
          if (file) {
            handleFileSelected(file);
            showToast('Image pasted from clipboard');
          }
          break;
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [handleFileSelected, showToast]);

  // Drag and drop on canvas
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) handleFileSelected(file);
  };

  // Mode presets
  const applyModePreset = (mode: 'outline' | 'tracing') => {
    if (mode === 'outline') {
      setLayers(prev => prev.map(l =>
        l.id === 'outline' ? { ...l, visible: true, opacity: 100 } :
        l.id === 'reference' ? { ...l, visible: false } : l
      ));
      showToast('Mode: Outline Colouring');
    } else {
      setLayers(prev => prev.map(l =>
        l.id === 'reference' ? { ...l, visible: true, locked: true, opacity: 35 } :
        l.id === 'outline' ? { ...l, visible: true, opacity: 60 } : l
      ));
      setActiveLayerId('sketch');
      showToast('Mode: Reference Tracing');
    }
  };

  // Pointer coordinates relative to internal canvas resolution
  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvasSize.width,
      y: ((e.clientY - rect.top) / rect.height) * canvasSize.height,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    if (activeTool === 'hand') {
      setIsDraggingCanvas(true);
      panStartRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
      return;
    }

    const pt = getCanvasPoint(e);
    startPtRef.current = pt;
    lastPtRef.current = pt;

    if (activeTool === 'eyedropper') {
      const comp = document.createElement('canvas');
      comp.width = canvasSize.width;
      comp.height = canvasSize.height;
      const cctx = comp.getContext('2d')!;
      cctx.fillStyle = '#ffffff';
      cctx.fillRect(0, 0, comp.width, comp.height);
      layers.forEach(l => {
        if (!l.visible) return;
        const c = canvasRefs.current[l.id];
        if (c) {
          cctx.globalAlpha = l.opacity / 100;
          cctx.drawImage(c, 0, 0);
        }
      });
      const px = cctx.getImageData(Math.floor(pt.x), Math.floor(pt.y), 1, 1).data;
      const sampled = rgbToHex(px[0], px[1], px[2]);
      setColor(sampled);
      addRecentColor(sampled);
      showToast(`Picked ${sampled.toUpperCase()}`);
      return;
    }

    const activeLayer = layers.find(l => l.id === activeLayerId);
    if (!activeLayer || activeLayer.locked || !activeLayer.visible) {
      showToast('Active layer is locked or hidden');
      return;
    }

    const targetCanvas = canvasRefs.current[activeLayerId];
    if (!targetCanvas) return;
    const ctx = targetCanvas.getContext('2d')!;

    if (activeTool === 'bucket') {
      pushUndoSnapshot(activeLayerId);
      const outlineCtx = canvasRefs.current.outline?.getContext('2d') || null;
      floodFillWithBoundary(ctx, outlineCtx, pt.x, pt.y, color, fillTolerance, brushOpacity / 100);
      addRecentColor(color);
      return;
    }

    pushUndoSnapshot(activeLayerId);
    isDrawingRef.current = true;

    if (activeTool === 'pencil' || activeTool === 'pen' || activeTool === 'brush' || activeTool === 'eraser') {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalCompositeOperation = activeTool === 'eraser' ? 'destination-out' : 'source-over';
      ctx.strokeStyle = color;
      ctx.lineWidth = activeTool === 'pencil' ? Math.max(1, brushSize * 0.5) : brushSize;
      ctx.globalAlpha = activeTool === 'eraser' ? 1 : (activeTool === 'brush' ? (brushOpacity / 100) * 0.7 : brushOpacity / 100);
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + 0.1, pt.y + 0.1);
      ctx.stroke();
      ctx.restore();
      if (activeTool !== 'eraser') addRecentColor(color);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activeTool === 'hand' && isDraggingCanvas) {
      setPan({
        x: panStartRef.current.panX + (e.clientX - panStartRef.current.x),
        y: panStartRef.current.panY + (e.clientY - panStartRef.current.y),
      });
      return;
    }
    if (!isDrawingRef.current) return;
    const pt = getCanvasPoint(e);

    if (activeTool === 'line' || activeTool === 'rect' || activeTool === 'circle') {
      const pCanvas = previewCanvasRef.current;
      if (!pCanvas) return;
      const pCtx = pCanvas.getContext('2d')!;
      pCtx.clearRect(0, 0, pCanvas.width, pCanvas.height);
      pCtx.save();
      pCtx.strokeStyle = color;
      pCtx.lineWidth = brushSize;
      pCtx.globalAlpha = brushOpacity / 100;
      pCtx.lineCap = 'round';
      pCtx.beginPath();
      const s = startPtRef.current;
      if (activeTool === 'line') {
        pCtx.moveTo(s.x, s.y);
        pCtx.lineTo(pt.x, pt.y);
      } else if (activeTool === 'rect') {
        pCtx.rect(s.x, s.y, pt.x - s.x, pt.y - s.y);
      } else {
        const rx = Math.abs(pt.x - s.x) / 2;
        const ry = Math.abs(pt.y - s.y) / 2;
        const cx = (pt.x + s.x) / 2;
        const cy = (pt.y + s.y) / 2;
        pCtx.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
      }
      pCtx.stroke();
      pCtx.restore();
      return;
    }

    const targetCanvas = canvasRefs.current[activeLayerId];
    if (!targetCanvas) return;
    const ctx = targetCanvas.getContext('2d')!;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalCompositeOperation = activeTool === 'eraser' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = color;
    ctx.lineWidth = activeTool === 'pencil' ? Math.max(1, brushSize * 0.5) : brushSize;
    ctx.globalAlpha = activeTool === 'eraser' ? 1 : (activeTool === 'brush' ? (brushOpacity / 100) * 0.7 : brushOpacity / 100);
    ctx.beginPath();
    ctx.moveTo(lastPtRef.current.x, lastPtRef.current.y);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    ctx.restore();
    lastPtRef.current = pt;
  };

  const handlePointerUp = () => {
    if (isDraggingCanvas) {
      setIsDraggingCanvas(false);
      return;
    }
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;

    if (activeTool === 'line' || activeTool === 'rect' || activeTool === 'circle') {
      const pCanvas = previewCanvasRef.current;
      const targetCanvas = canvasRefs.current[activeLayerId];
      if (pCanvas && targetCanvas) {
        const tCtx = targetCanvas.getContext('2d')!;
        tCtx.drawImage(pCanvas, 0, 0);
        pCanvas.getContext('2d')!.clearRect(0, 0, pCanvas.width, pCanvas.height);
        addRecentColor(color);
      }
    }
  };

  const handleWheelZoom = (e: React.WheelEvent) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.1 : -0.1;
    setZoom(z => Math.max(0.25, Math.min(4, +(z + delta).toFixed(2))));
  };

  const handleClearActiveLayer = () => {
    const activeLayer = layers.find(l => l.id === activeLayerId);
    if (!activeLayer || activeLayer.locked) return;
    const c = canvasRefs.current[activeLayerId];
    if (!c) return;
    pushUndoSnapshot(activeLayerId);
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
    showToast(`Cleared ${activeLayer.name}`);
  };

  // --- Save / Load / Delete Projects ---
  const handleSaveProject = () => {
    const layerImages: Record<LayerId, string> = {
      reference: canvasRefs.current.reference?.toDataURL('image/png') || '',
      fill: canvasRefs.current.fill?.toDataURL('image/png') || '',
      sketch: canvasRefs.current.sketch?.toDataURL('image/png') || '',
      outline: canvasRefs.current.outline?.toDataURL('image/png') || '',
    };
    const data: ProjectData = {
      id: projectId,
      name: projectName,
      width: canvasSize.width,
      height: canvasSize.height,
      updatedAt: Date.now(),
      layers,
      sketchSettings,
      layerImages,
    };
    const next = [data, ...savedProjects.filter(p => p.id !== projectId)].slice(0, 12);
    setSavedProjects(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      showToast('Project saved locally');
    } catch {
      showToast('Storage full - delete old projects');
    }
  };

  const handleOpenProject = (p: ProjectData) => {
    setProjectId(p.id);
    setProjectName(p.name);
    setCanvasSize({ width: p.width, height: p.height });
    setLayers(p.layers);
    setSketchSettings(p.sketchSettings);
    setShowWelcome(false);
    setShowProjectsModal(false);
    (['reference', 'fill', 'sketch', 'outline'] as LayerId[]).forEach(id => {
      if (p.layerImages[id]) restoreLayerFromDataUrl(id, p.layerImages[id]);
    });
    showToast(`Opened "${p.name}"`);
  };

  const handleDeleteProject = (id: string) => {
    const next = savedProjects.filter(p => p.id !== id);
    setSavedProjects(next);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  };

  const handleDuplicateProject = (p: ProjectData) => {
    const copy: ProjectData = { ...p, id: 'proj_' + Date.now(), name: p.name + ' (Copy)', updatedAt: Date.now() };
    const next = [copy, ...savedProjects];
    setSavedProjects(next);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  };

  // --- Export Artwork ---
  const handleExport = async () => {
    const out = document.createElement('canvas');
    out.width = canvasSize.width * exportScale;
    out.height = canvasSize.height * exportScale;
    const ctx = out.getContext('2d')!;
    if (exportFormat === 'jpg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, out.width, out.height);
    }
    ctx.scale(exportScale, exportScale);
    layers.forEach(l => {
      if (!l.visible) return;
      const c = canvasRefs.current[l.id];
      if (c) {
        ctx.globalAlpha = l.opacity / 100;
        ctx.drawImage(c, 0, 0);
      }
    });
    const mime = exportFormat === 'jpg' ? 'image/jpeg' : 'image/png';
    const filename = `${projectName.replace(/\s+/g, '_')}_${exportScale}x.${exportFormat}`;
    try {
      const dataUrl = out.toDataURL(mime, 0.94);
      if (Capacitor.isNativePlatform()) {
        const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
        const file = await Filesystem.writeFile({
          path: filename,
          data: base64,
          directory: Directory.Cache,
        });
        await Share.share({
          title: 'Artwork export',
          text: `${projectName} (${exportScale}x)`,
          url: file.uri,
          dialogTitle: 'Save or share artwork',
        });
      } else {
        const link = document.createElement('a');
        link.download = filename;
        link.href = dataUrl;
        link.click();
      }
      setShowExportModal(false);
      showToast(`Exported ${exportFormat.toUpperCase()} (${exportScale}x)`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showToast(`Unable to export artwork: ${message}`);
    }
  };

  const [rVal, gVal, bVal] = hexToRgb(color);
  const tools: { id: ToolId; label: string; icon: React.ReactNode }[] = [
    { id: 'bucket', label: 'Fill', icon: <PaintBucket size={18} /> },
    { id: 'pencil', label: 'Pencil', icon: <Pencil size={18} /> },
    { id: 'pen', label: 'Pen', icon: <PenTool size={18} /> },
    { id: 'brush', label: 'Brush', icon: <Brush size={18} /> },
    { id: 'eraser', label: 'Eraser', icon: <Eraser size={18} /> },
    { id: 'eyedropper', label: 'Pick', icon: <Pipette size={18} /> },
    { id: 'line', label: 'Line', icon: <Minus size={18} /> },
    { id: 'rect', label: 'Rect', icon: <Square size={18} /> },
    { id: 'circle', label: 'Circle', icon: <Circle size={18} /> },
    { id: 'hand', label: 'Pan', icon: <Hand size={18} /> },
  ];

  // Shared panel content for desktop sidebar & mobile drawer
  const renderPanelContent = () => (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Tabs */}
      <div className={`grid grid-cols-4 border-b text-xs font-medium ${darkMode ? 'border-zinc-800' : 'border-zinc-200'}`}>
        {[
          { id: 'outline', label: 'Outline', icon: <Sparkles size={14} /> },
          { id: 'layers', label: 'Layers', icon: <Layers size={14} /> },
          { id: 'color', label: 'Colour', icon: <Palette size={14} /> },
          { id: 'settings', label: 'Tool', icon: <Sliders size={14} /> },
        ].map(t => (
          <button
            key={t.id}
            onClick={() => setRightTab(t.id as typeof rightTab)}
            className={`flex flex-col items-center gap-1 py-2.5 transition ${
              rightTab === t.id
                ? 'text-blue-500 border-b-2 border-blue-500 bg-blue-500/10'
                : darkMode ? 'text-zinc-400 hover:text-zinc-200' : 'text-zinc-500 hover:text-zinc-900'
            }`}
          >
            {t.icon}
            <span>{t.label}</span>
          </button>
        ))}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-4 text-xs">
        {rightTab === 'outline' && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => applyModePreset('outline')}
                className="px-2.5 py-2 rounded-lg bg-blue-600/20 text-blue-400 border border-blue-500/30 font-medium hover:bg-blue-600/30 transition"
              >
                Outline Mode
              </button>
              <button
                onClick={() => applyModePreset('tracing')}
                className="px-2.5 py-2 rounded-lg bg-purple-600/20 text-purple-400 border border-purple-500/30 font-medium hover:bg-purple-600/30 transition"
              >
                Tracing Mode
              </button>
            </div>

            <div>
              <label className="block mb-1.5 font-semibold opacity-80">Conversion Mode</label>
              <div className="grid grid-cols-2 gap-1.5">
                {[
                  { id: 'colouring', label: 'Colouring Book' },
                  { id: 'lineart', label: 'Clean Line Art' },
                  { id: 'pencil', label: 'Pencil Sketch' },
                  { id: 'cartoon', label: 'Cartoon Outline' },
                  { id: 'detailed', label: 'Detailed Edges' },
                  { id: 'bw', label: 'B&W Drawing' },
                ].map(m => (
                  <button
                    key={m.id}
                    onClick={() => setSketchSettings(s => ({ ...s, mode: m.id as SketchMode }))}
                    className={`px-2 py-2 rounded-lg border text-left transition ${
                      sketchSettings.mode === m.id
                        ? 'border-blue-500 bg-blue-500/15 text-blue-400 font-semibold'
                        : darkMode ? 'border-zinc-700 hover:bg-zinc-800' : 'border-zinc-300 hover:bg-zinc-100'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            {[
              { key: 'sensitivity', label: 'Edge Sensitivity', min: 1, max: 100 },
              { key: 'thickness', label: 'Line Thickness', min: 0, max: 4 },
              { key: 'smoothness', label: 'Smoothness', min: 0, max: 5 },
              { key: 'detail', label: 'Detail Level', min: 1, max: 100 },
              { key: 'contrast', label: 'Contrast', min: -50, max: 100 },
              { key: 'brightness', label: 'Brightness', min: -50, max: 50 },
            ].map(sl => (
              <div key={sl.key}>
                <div className="flex justify-between mb-1">
                  <span className="opacity-80">{sl.label}</span>
                  <span className="font-mono">{sketchSettings[sl.key as keyof SketchSettings] as number}</span>
                </div>
                <input
                  type="range"
                  min={sl.min}
                  max={sl.max}
                  value={sketchSettings[sl.key as keyof SketchSettings] as number}
                  onChange={e => setSketchSettings(s => ({ ...s, [sl.key]: Number(e.target.value) }))}
                  className="w-full accent-blue-500"
                />
              </div>
            ))}

            <label className="flex items-center justify-between py-1 cursor-pointer">
              <span>Remove White Background</span>
              <input
                type="checkbox"
                checked={sketchSettings.removeBg}
                onChange={e => setSketchSettings(s => ({ ...s, removeBg: e.target.checked }))}
                className="w-4 h-4 accent-blue-500"
              />
            </label>

            <button
              onClick={() => runSketchGenerator(sketchSettings)}
              disabled={!hasSourceImage || isProcessing}
              className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white font-semibold flex items-center justify-center gap-2 transition"
            >
              <Sparkles size={15} />
              {isProcessing ? 'Processing...' : 'Regenerate Outlines'}
            </button>
          </>
        )}

        {rightTab === 'layers' && (
          <div className="space-y-2.5">
            {[...layers].reverse().map(layer => (
              <div
                key={layer.id}
                onClick={() => setActiveLayerId(layer.id)}
                className={`p-2.5 rounded-xl border cursor-pointer transition ${
                  activeLayerId === layer.id
                    ? 'border-blue-500 bg-blue-500/10'
                    : darkMode ? 'border-zinc-800 bg-zinc-900/60 hover:border-zinc-700' : 'border-zinc-200 bg-zinc-50 hover:border-zinc-300'
                }`}
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold text-xs truncate">{layer.name}</span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={e => {
                        e.stopPropagation();
                        setLayers(prev => prev.map(l => l.id === layer.id ? { ...l, locked: !l.locked } : l));
                      }}
                      className={`p-1 rounded hover:bg-zinc-500/20 ${layer.locked ? 'text-amber-400' : 'opacity-50'}`}
                      title="Lock/Unlock"
                    >
                      {layer.locked ? <Lock size={14} /> : <Unlock size={14} />}
                    </button>
                    <button
                      onClick={e => {
                        e.stopPropagation();
                        setLayers(prev => prev.map(l => l.id === layer.id ? { ...l, visible: !l.visible } : l));
                      }}
                      className={`p-1 rounded hover:bg-zinc-500/20 ${!layer.visible ? 'opacity-40' : ''}`}
                      title="Show/Hide"
                    >
                      {layer.visible ? <Eye size={14} /> : <EyeOff size={14} />}
                    </button>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] opacity-60 w-8">Opac</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={layer.opacity}
                    onClick={e => e.stopPropagation()}
                    onChange={e => {
                      const val = Number(e.target.value);
                      setLayers(prev => prev.map(l => l.id === layer.id ? { ...l, opacity: val } : l));
                    }}
                    className="flex-1 accent-blue-500"
                  />
                  <span className="text-[10px] font-mono w-8 text-right">{layer.opacity}%</span>
                </div>
              </div>
            ))}
            <button
              onClick={handleClearActiveLayer}
              className="w-full py-2 mt-2 rounded-lg border border-red-500/40 text-red-400 hover:bg-red-500/10 font-medium flex items-center justify-center gap-1.5"
            >
              <Trash2 size={14} /> Clear Active Layer
            </button>
          </div>
        )}

        {rightTab === 'color' && (
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <input
                type="color"
                value={color}
                onChange={e => setColor(e.target.value)}
                className="w-12 h-12 rounded-xl cursor-pointer border-0 bg-transparent"
              />
              <div className="flex-1">
                <label className="block text-[10px] opacity-60 mb-1">HEX</label>
                <input
                  type="text"
                  value={color}
                  onChange={e => /^#[0-9A-Fa-f]{0,6}$/.test(e.target.value) && setColor(e.target.value)}
                  className={`w-full px-2.5 py-1.5 rounded-lg border font-mono text-xs ${
                    darkMode ? 'bg-zinc-900 border-zinc-700' : 'bg-white border-zinc-300'
                  }`}
                />
              </div>
            </div>

            <div className="space-y-2">
              {[
                { label: 'R', val: rVal, ch: (v: number) => setColor(rgbToHex(v, gVal, bVal)), cls: 'accent-red-500' },
                { label: 'G', val: gVal, ch: (v: number) => setColor(rgbToHex(rVal, v, bVal)), cls: 'accent-green-500' },
                { label: 'B', val: bVal, ch: (v: number) => setColor(rgbToHex(rVal, gVal, v)), cls: 'accent-blue-500' },
              ].map(c => (
                <div key={c.label} className="flex items-center gap-2">
                  <span className="w-4 font-bold opacity-70">{c.label}</span>
                  <input
                    type="range"
                    min={0}
                    max={255}
                    value={c.val}
                    onChange={e => c.ch(Number(e.target.value))}
                    className={`flex-1 ${c.cls}`}
                  />
                  <span className="w-7 text-right font-mono">{c.val}</span>
                </div>
              ))}
            </div>

            <div>
              <div className="text-[11px] font-semibold opacity-70 mb-1.5">Recent</div>
              <div className="grid grid-cols-6 gap-1.5">
                {recentColors.map((hex, i) => (
                  <button
                    key={hex + i}
                    onClick={() => setColor(hex)}
                    style={{ backgroundColor: hex }}
                    className={`h-7 rounded-lg border ${color === hex ? 'ring-2 ring-blue-500 border-white' : 'border-zinc-500/30'}`}
                  />
                ))}
              </div>
            </div>

            <div>
              <div className="text-[11px] font-semibold opacity-70 mb-1.5">Studio Palette</div>
              <div className="grid grid-cols-6 gap-1.5">
                {BASIC_PALETTE.map(hex => (
                  <button
                    key={hex}
                    onClick={() => setColor(hex)}
                    style={{ backgroundColor: hex }}
                    className={`h-7 rounded-lg border ${color === hex ? 'ring-2 ring-blue-500 border-white' : 'border-zinc-500/30'}`}
                  />
                ))}
              </div>
            </div>
          </div>
        )}

        {rightTab === 'settings' && (
          <div className="space-y-4">
            <div>
              <div className="flex justify-between mb-1">
                <span>Brush / Stroke Size</span>
                <span className="font-mono">{brushSize}px</span>
              </div>
              <input
                type="range"
                min={1}
                max={80}
                value={brushSize}
                onChange={e => setBrushSize(Number(e.target.value))}
                className="w-full accent-blue-500"
              />
            </div>
            <div>
              <div className="flex justify-between mb-1">
                <span>Opacity</span>
                <span className="font-mono">{brushOpacity}%</span>
              </div>
              <input
                type="range"
                min={5}
                max={100}
                value={brushOpacity}
                onChange={e => setBrushOpacity(Number(e.target.value))}
                className="w-full accent-blue-500"
              />
            </div>
            <div>
              <div className="flex justify-between mb-1">
                <span>Flood-Fill Tolerance</span>
                <span className="font-mono">{fillTolerance}</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={fillTolerance}
                onChange={e => setFillTolerance(Number(e.target.value))}
                className="w-full accent-blue-500"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div
      className={`w-screen h-screen overflow-hidden flex flex-col select-none transition-colors ${
        darkMode ? 'bg-zinc-950 text-zinc-100' : 'bg-zinc-100 text-zinc-900'
      }`}
    >
      {/* Hidden File & Camera Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={e => handleFileSelected(e.target.files?.[0])}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={e => handleFileSelected(e.target.files?.[0])}
      />

      {/* Top Toolbar */}
      <header
        className={`h-13 shrink-0 px-3 flex items-center justify-between border-b gap-2 ${
          darkMode ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-zinc-200'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-blue-500 to-purple-600 flex items-center justify-center text-white shrink-0">
            <Sparkles size={16} />
          </div>
          {editingName ? (
            <input
              autoFocus
              value={projectName}
              onChange={e => setProjectName(e.target.value)}
              onBlur={() => setEditingName(false)}
              onKeyDown={e => e.key === 'Enter' && setEditingName(false)}
              className={`px-2 py-1 rounded text-sm font-semibold border outline-none ${
                darkMode ? 'bg-zinc-800 border-zinc-600' : 'bg-zinc-100 border-zinc-300'
              }`}
            />
          ) : (
            <button
              onClick={() => setEditingName(true)}
              className="text-sm font-semibold truncate hover:text-blue-400 transition"
              title="Click to rename"
            >
              {projectName}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            className="p-2 rounded-lg hover:bg-zinc-500/20 disabled:opacity-30"
            title="Undo"
          >
            <Undo2 size={17} />
          </button>
          <button
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            className="p-2 rounded-lg hover:bg-zinc-500/20 disabled:opacity-30"
            title="Redo"
          >
            <Redo2 size={17} />
          </button>

          <div className="hidden md:flex items-center gap-0.5 mx-2 px-1 py-0.5 rounded-lg bg-zinc-500/10">
            <button onClick={() => setZoom(z => Math.max(0.25, +(z - 0.15).toFixed(2)))} className="p-1.5 hover:bg-zinc-500/20 rounded">
              <ZoomOut size={15} />
            </button>
            <span className="text-xs font-mono w-12 text-center">{Math.round(zoom * 100)}%</span>
            <button onClick={() => setZoom(z => Math.min(4, +(z + 0.15).toFixed(2)))} className="p-1.5 hover:bg-zinc-500/20 rounded">
              <ZoomIn size={15} />
            </button>
            <button onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }} className="p-1.5 hover:bg-zinc-500/20 rounded" title="Reset View">
              <RotateCcw size={14} />
            </button>
          </div>

          <button
            onClick={openImagePicker}
            className="px-2.5 py-1.5 rounded-lg bg-blue-600/20 text-blue-400 hover:bg-blue-600/30 text-xs font-medium flex items-center gap-1.5"
            title="Import Image"
          >
            <Upload size={15} />
            <span className="hidden sm:inline">Import</span>
          </button>

          <button onClick={handleSaveProject} className="p-2 rounded-lg hover:bg-zinc-500/20" title="Save Project">
            <Save size={17} />
          </button>
          <button onClick={() => setShowProjectsModal(true)} className="p-2 rounded-lg hover:bg-zinc-500/20" title="My Projects">
            <FolderOpen size={17} />
          </button>
          <button
            onClick={() => setShowExportModal(true)}
            className="px-2.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold flex items-center gap-1.5"
          >
            <Download size={15} />
            <span className="hidden sm:inline">Export</span>
          </button>
          <button onClick={() => setDarkMode(d => !d)} className="p-2 rounded-lg hover:bg-zinc-500/20" title="Toggle Theme">
            {darkMode ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button
            onClick={() => setMobileDrawerOpen(true)}
            className="lg:hidden p-2 rounded-lg hover:bg-zinc-500/20"
            title="Open Studio Panel"
          >
            <Layers size={17} />
          </button>
        </div>
      </header>

      {/* Main Studio Body */}
      <div className="flex-1 flex overflow-hidden relative">
        {/* Desktop Left Drawing Toolbar */}
        <aside
          className={`hidden md:flex flex-col w-14 shrink-0 border-r py-2 items-center gap-1 overflow-y-auto ${
            darkMode ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-zinc-200'
          }`}
        >
          {tools.map(t => (
            <button
              key={t.id}
              onClick={() => setActiveTool(t.id)}
              title={t.label}
              className={`w-10 h-10 rounded-xl flex items-center justify-center transition ${
                activeTool === t.id
                  ? 'bg-blue-600 text-white shadow-lg shadow-blue-600/30'
                  : darkMode ? 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100' : 'text-zinc-600 hover:bg-zinc-100'
              }`}
            >
              {t.icon}
            </button>
          ))}
          <div className="flex-1" />
          <div
            onClick={() => { setRightTab('color'); setRightOpen(true); }}
            style={{ backgroundColor: color }}
            className="w-8 h-8 rounded-full border-2 border-white shadow cursor-pointer"
            title="Active Colour"
          />
        </aside>

        {/* Center Multi-Layer Canvas Viewport */}
        <main
          onDragOver={e => e.preventDefault()}
          onDrop={handleDrop}
          onWheel={handleWheelZoom}
          className={`flex-1 relative overflow-hidden flex items-center justify-center ${
            darkMode ? 'bg-zinc-950' : 'bg-zinc-200'
          }`}
        >
          <div
            style={{
              width: canvasSize.width,
              height: canvasSize.height,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className="relative shadow-2xl rounded-sm overflow-hidden bg-white shrink-0"
          >
            {layers.map(layer => (
              <canvas
                key={layer.id}
                ref={el => { canvasRefs.current[layer.id] = el; }}
                width={canvasSize.width}
                height={canvasSize.height}
                style={{
                  opacity: layer.visible ? layer.opacity / 100 : 0,
                  pointerEvents: 'none',
                }}
                className="absolute inset-0 w-full h-full"
              />
            ))}
            {/* Live Shape Preview & Pointer Capture Layer */}
            <canvas
              ref={previewCanvasRef}
              width={canvasSize.width}
              height={canvasSize.height}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              style={{
                touchAction: 'none',
                cursor: activeTool === 'hand' ? (isDraggingCanvas ? 'grabbing' : 'grab') : 'crosshair',
              }}
              className="absolute inset-0 w-full h-full"
            />
          </div>

          {/* Toggle Right Panel Button (Desktop) */}
          <button
            onClick={() => setRightOpen(o => !o)}
            className={`hidden lg:flex absolute right-0 top-1/2 -translate-y-1/2 p-1.5 rounded-l-lg border border-r-0 ${
              darkMode ? 'bg-zinc-900 border-zinc-700 text-zinc-300' : 'bg-white border-zinc-300 text-zinc-700'
            }`}
            title="Toggle Studio Panel"
          >
            {rightOpen ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
          </button>
        </main>

        {/* Desktop Right Panel */}
        {rightOpen && (
          <aside
            className={`hidden lg:flex flex-col w-72 shrink-0 border-l ${
              darkMode ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-zinc-200'
            }`}
          >
            {renderPanelContent()}
          </aside>
        )}
      </div>

      {/* Mobile Bottom Toolbar */}
      <nav
        className={`md:hidden h-14 shrink-0 border-t flex items-center gap-1 px-2 overflow-x-auto ${
          darkMode ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-zinc-200'
        }`}
      >
        {tools.map(t => (
          <button
            key={t.id}
            onClick={() => setActiveTool(t.id)}
            className={`p-2.5 rounded-xl shrink-0 ${
              activeTool === t.id ? 'bg-blue-600 text-white' : darkMode ? 'text-zinc-400' : 'text-zinc-600'
            }`}
          >
            {t.icon}
          </button>
        ))}
        <button
          onClick={() => setMobileDrawerOpen(true)}
          style={{ backgroundColor: color }}
          className="w-8 h-8 rounded-full border-2 border-white shrink-0 ml-1"
        />
      </nav>

      {/* Mobile Slide-Up Drawer */}
      {mobileDrawerOpen && (
        <div className="lg:hidden fixed inset-0 z-50 bg-black/60 flex items-end" onClick={() => setMobileDrawerOpen(false)}>
          <div
            onClick={e => e.stopPropagation()}
            className={`w-full h-[70vh] rounded-t-2xl flex flex-col overflow-hidden ${
              darkMode ? 'bg-zinc-900 text-zinc-100' : 'bg-white text-zinc-900'
            }`}
          >
            <div className="flex items-center justify-between px-4 py-2 border-b border-zinc-700/40">
              <span className="font-semibold text-sm">Studio Panel</span>
              <button onClick={() => setMobileDrawerOpen(false)} className="p-1.5 rounded-lg hover:bg-zinc-500/20">
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 overflow-hidden">{renderPanelContent()}</div>
          </div>
        </div>
      )}

      {/* Welcome / Quick Start Overlay */}
      {showWelcome && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div
            className={`w-full max-w-lg rounded-2xl p-6 border shadow-2xl ${
              darkMode ? 'bg-zinc-900 border-zinc-800 text-zinc-100' : 'bg-white border-zinc-200 text-zinc-900'
            }`}
          >
            <div className="flex items-center gap-3 mb-2">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-blue-500 to-purple-600 flex items-center justify-center text-white">
                <Sparkles size={20} />
              </div>
              <div>
                <h1 className="text-xl font-bold tracking-tight">SKETCH & COLOUR STUDIO</h1>
                <p className="text-xs opacity-70">Upload any photo, generate crisp outlines & colour with pro layers</p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 mt-5">
              <button
                onClick={openImagePicker}
                className="p-4 rounded-xl bg-blue-600 hover:bg-blue-500 text-white flex flex-col items-center gap-2 transition"
              >
                <Upload size={22} />
                <span className="text-sm font-semibold">Upload Image</span>
              </button>
              <button
                onClick={openCamera}
                className={`p-4 rounded-xl border flex flex-col items-center gap-2 transition ${
                  darkMode ? 'border-zinc-700 hover:bg-zinc-800' : 'border-zinc-300 hover:bg-zinc-100'
                }`}
              >
                <Camera size={22} />
                <span className="text-sm font-semibold">Use Camera</span>
              </button>
              <button
                onClick={() => {
                  const sample = createSampleImageDataUrl();
                  loadImageIntoStudio(sample, 'Landscape Sample');
                }}
                className={`p-4 rounded-xl border flex flex-col items-center gap-2 transition ${
                  darkMode ? 'border-zinc-700 hover:bg-zinc-800' : 'border-zinc-300 hover:bg-zinc-100'
                }`}
              >
                <ImageIcon size={22} />
                <span className="text-sm font-semibold">Try Sample Art</span>
              </button>
              <button
                onClick={() => {
                  clearAllCanvases();
                  setShowWelcome(false);
                  setActiveLayerId('sketch');
                }}
                className={`p-4 rounded-xl border flex flex-col items-center gap-2 transition ${
                  darkMode ? 'border-zinc-700 hover:bg-zinc-800' : 'border-zinc-300 hover:bg-zinc-100'
                }`}
              >
                <Maximize2 size={22} />
                <span className="text-sm font-semibold">Blank Canvas</span>
              </button>
            </div>
            <p className="text-[11px] opacity-60 text-center mt-4 flex items-center justify-center gap-1.5">
              <ClipboardPaste size={13} /> Tip: Drag & drop an image or press Ctrl + V anytime
            </p>
          </div>
        </div>
      )}

      {/* My Projects Modal */}
      {showProjectsModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4" onClick={() => setShowProjectsModal(false)}>
          <div
            onClick={e => e.stopPropagation()}
            className={`w-full max-w-2xl max-h-[80vh] rounded-2xl border flex flex-col overflow-hidden ${
              darkMode ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-zinc-200'
            }`}
          >
            <div className="px-5 py-3.5 border-b border-zinc-700/30 flex items-center justify-between">
              <h2 className="font-bold">My Saved Projects ({savedProjects.length})</h2>
              <button onClick={() => setShowProjectsModal(false)} className="p-1.5 rounded-lg hover:bg-zinc-500/20">
                <X size={18} />
              </button>
            </div>
            <div className="p-4 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-3">
              {savedProjects.length === 0 ? (
                <p className="text-sm opacity-60 col-span-2 text-center py-8">No saved projects yet. Click Save in the top bar.</p>
              ) : savedProjects.map(p => (
                <div key={p.id} className={`p-3 rounded-xl border ${darkMode ? 'border-zinc-800 bg-zinc-950/60' : 'border-zinc-200 bg-zinc-50'}`}>
                  <div className="font-semibold text-sm truncate mb-1">{p.name}</div>
                  <div className="text-[11px] opacity-60 mb-3">{new Date(p.updatedAt).toLocaleString()}</div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => handleOpenProject(p)}
                      className="flex-1 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-500"
                    >
                      Open
                    </button>
                    <button
                      onClick={() => handleDuplicateProject(p)}
                      className="p-1.5 rounded-lg border border-zinc-600/40 hover:bg-zinc-500/20"
                      title="Duplicate"
                    >
                      <Copy size={14} />
                    </button>
                    <button
                      onClick={() => handleDeleteProject(p.id)}
                      className="p-1.5 rounded-lg border border-red-500/40 text-red-400 hover:bg-red-500/10"
                      title="Delete"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Export Modal */}
      {showExportModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4" onClick={() => setShowExportModal(false)}>
          <div
            onClick={e => e.stopPropagation()}
            className={`w-full max-w-sm rounded-2xl border p-5 space-y-4 ${
              darkMode ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-zinc-200'
            }`}
          >
            <div className="flex items-center justify-between">
              <h2 className="font-bold">Export Artwork</h2>
              <button onClick={() => setShowExportModal(false)} className="p-1 hover:bg-zinc-500/20 rounded-lg">
                <X size={18} />
              </button>
            </div>
            <div>
              <label className="block text-xs opacity-70 mb-1.5">Format</label>
              <div className="grid grid-cols-2 gap-2">
                {(['png', 'jpg'] as const).map(f => (
                  <button
                    key={f}
                    onClick={() => setExportFormat(f)}
                    className={`py-2 rounded-lg border text-xs font-semibold uppercase ${
                      exportFormat === f ? 'border-blue-500 bg-blue-500/15 text-blue-400' : 'border-zinc-700/60'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block text-xs opacity-70 mb-1.5">Resolution</label>
              <div className="grid grid-cols-2 gap-2">
                {([1, 2] as const).map(s => (
                  <button
                    key={s}
                    onClick={() => setExportScale(s)}
                    className={`py-2 rounded-lg border text-xs font-semibold ${
                      exportScale === s ? 'border-blue-500 bg-blue-500/15 text-blue-400' : 'border-zinc-700/60'
                    }`}
                  >
                    {s}x ({canvasSize.width * s}×{canvasSize.height * s})
                  </button>
                ))}
              </div>
            </div>
            <button
              onClick={handleExport}
              className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold flex items-center justify-center gap-2"
            >
              <Download size={16} /> Download {exportFormat.toUpperCase()}
            </button>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-16 md:bottom-5 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full bg-zinc-900 border border-zinc-700 text-white text-xs font-medium shadow-xl flex items-center gap-2">
          <Check size={14} className="text-emerald-400" />
          {toast}
        </div>
      )}
    </div>
  );
}