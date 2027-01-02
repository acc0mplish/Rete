/*
 * Deterministic synthetic WebCodecs canvas lab for benchmark scene #178.
 * This file is injected into a dedicated blank secure local page. It performs
 * no capture, network I/O, storage, or hardware input. The offerReteChunk
 * Playwright binding supplies the transport; receivedReteChunk reports actual
 * verified deliveries. Timestamps in rows are performance.now() milliseconds.
 */
(() => {
  "use strict";

  const WIDTH = 960;
  const HEIGHT = 540;
  const FPS = 20;
  const FRAME_COUNT = 120;
  const KEY_INTERVAL = 40;
  const FRAME_US = Math.round(1000000 / FPS);
  const BITRATE = 1800000;
  const DEADLINE_MS = 35000;
  const FIRST_KEY_FLUSH_TIMEOUT_MS = 5000;
  const CODEC_CANDIDATES = ["avc1.42001f", "avc1.42e01f"];
  const SCENES = ["static", "edit", "scroll", "motion", "switch"];

  const MAX_ENCODE_QUEUE = 8;
  const MAX_DECODE_QUEUE = 6;
  // Decoded-frame FIFO capacity covers the whole session; frames are never dropped.
  const MAX_PENDING_PRESENT = FRAME_COUNT;

  const CELL = 8;
  const CELL_GAP = 4;
  const MARKER_PAD = 2;
  const MARKER_W = MARKER_PAD * 2 + 8 * CELL + 7 * CELL_GAP;
  const MARKER_H = MARKER_PAD * 2 + 2 * CELL + CELL_GAP;
  const EDIT_RECT = { x: 840, y: 460, w: 96, h: 54 };
  const STATIC_MARKER_CODE = 0xa5;
  const STATIC_MARKER_POS = { x: EDIT_RECT.x, y: EDIT_RECT.y + 30 };
  const EDIT_MARKER_POS = { x: EDIT_RECT.x, y: EDIT_RECT.y + 30 };
  const SCROLL_VIEWPORT = { x: 240, y: 135, w: 480, h: 270 };
  const SCROLL_MARKER_POS = {
    x: SCROLL_VIEWPORT.x + SCROLL_VIEWPORT.w - MARKER_W - 8,
    y: SCROLL_VIEWPORT.y + 8,
  };
  const MOTION_MARKER_POS = { x: 840, y: 18 };
  const SWITCH_MARKER_POS = { x: 840, y: 12 };
  const SWITCH_INTERVAL = 10;

  const FONT_UI = 'system-ui, -apple-system, "Segoe UI", sans-serif';
  const FONT_MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
  const INK = "#0f172a";
  const MUTED = "#64748b";
  const BORDER = "#d8e1ec";

  const ACCENTS = [
    { main: "#2563eb", soft: "#dbeafe", dark: "#1e40af" },
    { main: "#0f766e", soft: "#ccfbf1", dark: "#115e59" },
    { main: "#4f46e5", soft: "#e0e7ff", dark: "#3730a3" },
    { main: "#15803d", soft: "#dcfce7", dark: "#166534" },
    { main: "#b45309", soft: "#fef3c7", dark: "#92400e" },
    { main: "#be123c", soft: "#ffe4e6", dark: "#9f1239" },
  ];
  const DARK_ACCENTS = [
    { main: "#38bdf8", soft: "#0c4a6e", dark: "#7dd3fc" },
    { main: "#2dd4bf", soft: "#134e4a", dark: "#99f6e4" },
    { main: "#fbbf24", soft: "#78350f", dark: "#fde68a" },
    { main: "#a78bfa", soft: "#4c1d95", dark: "#ddd6fe" },
  ];

  const SCROLL_NAMES = [
    "Harbor", "Summit", "Cedar", "Quartz", "Maple", "Delta",
    "Beacon", "Grove", "Juniper", "Lumen", "Onyx", "Pine",
  ];

  let currentRun = null;

  // ---------- deterministic helpers ----------

  function hash32(a, b, c) {
    let h = (a | 0) ^ Math.imul(b | 0, 0x9e3779b1) ^ Math.imul(c | 0, 0x85ebca77);
    h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
    h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
    return (h ^ (h >>> 16)) >>> 0;
  }

  function hashString(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function normalizeSeed(seed) {
    if (seed === undefined || seed === null) return 0;
    if (typeof seed === "number") return Number.isFinite(seed) ? Math.trunc(seed) >>> 0 : null;
    if (typeof seed === "string") return hashString(seed);
    return null;
  }

  function pingPong(value, span) {
    const period = span * 2;
    const m = ((value % period) + period) % period;
    return m <= span ? m : period - m;
  }

  function freshValue(seed, dataKey, freshIndex, salt, min, max) {
    const extra = freshIndex === null ? 0 : freshIndex + 1;
    return min + (hash32(seed ^ dataKey, salt, extra) % (max - min + 1));
  }

  function pickWorkspaceAccent(seed) {
    return ACCENTS[hash32(seed, 101, 0) % ACCENTS.length];
  }

  function pickDarkAccent(seed) {
    return DARK_ACCENTS[hash32(seed, 202, 0) % DARK_ACCENTS.length];
  }

  // ---------- drawing helpers ----------

  function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function fillRound(ctx, x, y, w, h, r, fill, stroke, lineWidth) {
    roundRectPath(ctx, x, y, w, h, r);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth || 1;
      ctx.stroke();
    }
  }

  function drawText(ctx, value, x, y, size, weight, color, align) {
    ctx.font = `${weight} ${size}px ${FONT_UI}`;
    ctx.fillStyle = color;
    ctx.textAlign = align || "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(value, x, y);
  }

  function drawMono(ctx, value, x, y, size, weight, color) {
    ctx.font = `${weight} ${size}px ${FONT_MONO}`;
    ctx.fillStyle = color;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(value, x, y);
  }

  function markerBit(code, row, col) {
    const bit = (code >> col) & 1;
    return row === 0 ? bit : 1 - bit;
  }

  function drawMarker(ctx, x, y, code) {
    ctx.save();
    ctx.fillStyle = "#64748b";
    ctx.fillRect(x, y, MARKER_W, MARKER_H);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 8; col++) {
        ctx.fillStyle = markerBit(code & 0xff, row, col) ? "#ffffff" : "#0b1220";
        ctx.fillRect(
          x + MARKER_PAD + col * (CELL + CELL_GAP),
          y + MARKER_PAD + row * (CELL + CELL_GAP),
          CELL,
          CELL,
        );
      }
    }
    ctx.restore();
  }

  function checkMarker(ctx, x, y, code) {
    const image = ctx.getImageData(x, y, MARKER_W, MARKER_H);
    const data = image.data;
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 8; col++) {
        const cellX = MARKER_PAD + col * (CELL + CELL_GAP) + 3;
        const cellY = MARKER_PAD + row * (CELL + CELL_GAP) + 3;
        let luma = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const offset = ((cellY + dy) * MARKER_W + cellX + dx) * 4;
            luma += 0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2];
          }
        }
        const bit = luma / 4 > 128 ? 1 : 0;
        if (bit !== markerBit(code & 0xff, row, col)) return false;
      }
    }
    return true;
  }

  // ---------- synthetic desktop pages ----------

  function paintWorkspaceBase(ctx, seed, freshIndex) {
    ctx.save();
    const accent = pickWorkspaceAccent(seed);
    const dataKey = hash32(seed ^ 0x51ed270b, freshIndex === null ? 0 : freshIndex + 1, 47);
    const titles = ["Operations overview", "Workspace summary", "Desktop telemetry", "Canvas operations"];
    const title = titles[hash32(seed, 71, 0) % titles.length];

    ctx.fillStyle = "#e9eef4";
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    // Top bar.
    ctx.fillStyle = "#111c2e";
    ctx.fillRect(0, 0, WIDTH, 44);
    fillRound(ctx, 16, 12, 20, 20, 5, accent.main);
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(22, 18, 8, 8);
    drawText(ctx, "WORKSPACE", 46, 28, 15, 700, "#f8fafc");
    const tabs = ["Overview", "Activity", "Reports", "Team"];
    for (let i = 0; i < tabs.length; i++) {
      const x = 214 + i * 92;
      drawText(ctx, tabs[i], x, 27, 13, i === 0 ? 700 : 500, i === 0 ? "#ffffff" : "#93a4ba");
      if (i === 0) fillRound(ctx, x, 36, 58, 3, 1.5, accent.main);
    }

    // Sidebar.
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 44, 176, HEIGHT - 44);
    ctx.fillStyle = BORDER;
    ctx.fillRect(175, 44, 1, HEIGHT - 44);
    const nav = ["Overview", "Activity", "Reports", "Team", "Settings"];
    for (let i = 0; i < nav.length; i++) {
      const y = 64 + i * 46;
      if (i === 0) fillRound(ctx, 12, y, 152, 36, 9, accent.soft);
      fillRound(ctx, 26, y + 10, 16, 16, 4, i === 0 ? accent.main : "#cbd5e1");
      fillRound(ctx, 31, y + 15, 6, 6, 2, i === 0 ? "#ffffff" : "#f8fafc");
      drawText(ctx, nav[i], 52, y + 23, 13, i === 0 ? 700 : 500, i === 0 ? accent.dark : "#475569");
    }
    fillRound(ctx, 16, 446, 144, 62, 10, accent.soft);
    drawText(ctx, "Synthetic", 28, 470, 12, 700, accent.dark);
    drawText(ctx, "canvas data", 28, 487, 10, 500, "#475569");

    // Page heading.
    drawText(ctx, title, 196, 78, 24, 700, INK);
    drawText(ctx, "Synthetic desktop rows and charts", 196, 98, 12, 500, MUTED);
    fillRound(ctx, 836, 62, 104, 24, 12, "#ffffff", BORDER);
    ctx.beginPath();
    ctx.arc(851, 74, 4, 0, Math.PI * 2);
    ctx.fillStyle = accent.main;
    ctx.fill();
    drawText(ctx, "SYNTHETIC", 861, 78, 9, 700, MUTED);

    // KPI cards.
    const kpiLabels = ["Active items", "Throughput", "Review queue"];
    const kpiValues = [
      String(freshValue(seed, dataKey, freshIndex, 301, 120, 199)),
      `${freshValue(seed, dataKey, freshIndex, 302, 64, 98)}%`,
      String(freshValue(seed, dataKey, freshIndex, 303, 8, 49)),
    ];
    for (let i = 0; i < 3; i++) {
      const x = 196 + i * 254;
      fillRound(ctx, x, 110, 236, 78, 12, "#ffffff", BORDER);
      fillRound(ctx, x + 14, 124, 36, 36, 9, accent.soft);
      ctx.fillStyle = accent.main;
      ctx.fillRect(x + 21, 143, 5, 10);
      ctx.fillRect(x + 28, 137, 5, 16);
      ctx.fillRect(x + 35, 140, 5, 13);
      drawText(ctx, kpiLabels[i], x + 62, 133, 11, 600, MUTED);
      drawText(ctx, kpiValues[i], x + 62, 162, 24, 700, INK);
    }

    // Chart card.
    fillRound(ctx, 196, 200, 500, 224, 12, "#ffffff", BORDER);
    drawText(ctx, "Weekly volume", 216, 226, 14, 700, INK);
    drawText(ctx, "Synthetic index, 12 intervals", 216, 243, 11, 500, MUTED);
    ctx.beginPath();
    ctx.arc(572, 231, 4, 0, Math.PI * 2);
    ctx.fillStyle = accent.main;
    ctx.fill();
    drawText(ctx, "Volume", 581, 235, 10, 600, MUTED);
    ctx.beginPath();
    ctx.arc(632, 231, 4, 0, Math.PI * 2);
    ctx.fillStyle = "#f59e0b";
    ctx.fill();
    drawText(ctx, "Trend", 641, 235, 10, 600, MUTED);
    const plotLeft = 236;
    const plotRight = 676;
    const baseline = 388;
    const plotHeight = 124;
    for (let g = 0; g <= 4; g++) {
      const y = baseline - Math.round((plotHeight * g) / 4);
      ctx.strokeStyle = "#e6edf5";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, y + 0.5);
      ctx.lineTo(plotRight, y + 0.5);
      ctx.stroke();
      drawText(ctx, String(g * 25), 226, y + 4, 9, 500, "#94a3b8", "right");
    }
    const chartValues = [];
    const highlight = freshValue(seed, dataKey, freshIndex, 333, 0, 11);
    for (let i = 0; i < 12; i++) {
      chartValues.push(freshValue(seed, dataKey, freshIndex, 340 + i, 22, 95));
    }
    const step = (plotRight - plotLeft) / 12;
    const barW = 18;
    for (let i = 0; i < 12; i++) {
      const barH = Math.max(5, Math.round((chartValues[i] * plotHeight) / 100));
      const barX = Math.round(plotLeft + i * step + (step - barW) / 2);
      fillRound(ctx, barX, baseline - barH, barW, barH, 3, i === highlight ? accent.dark : accent.main);
      drawText(ctx, String(i + 1).padStart(2, "0"), Math.round(plotLeft + (i + 0.5) * step), 404, 9, 500, "#94a3b8", "center");
    }
    ctx.beginPath();
    for (let i = 0; i < 12; i++) {
      const x = plotLeft + (i + 0.5) * step;
      const y = baseline - Math.round((chartValues[i] * plotHeight) / 100);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.stroke();
    for (let i = 0; i < 12; i++) {
      const x = plotLeft + (i + 0.5) * step;
      const y = baseline - Math.round((chartValues[i] * plotHeight) / 100);
      ctx.beginPath();
      ctx.arc(x, y, 2.2, 0, Math.PI * 2);
      ctx.fillStyle = "#f59e0b";
      ctx.fill();
    }

    // Recent row list.
    fillRound(ctx, 712, 200, 228, 224, 12, "#ffffff", BORDER);
    drawText(ctx, "Recent rows", 730, 226, 14, 700, INK);
    drawText(ctx, "Seeded entries", 730, 243, 11, 500, MUTED);
    const rowNames = ["Harbor", "Summit", "Cedar", "Quartz", "Maple", "Delta"];
    const statusText = ["OK", "RUN", "HOLD"];
    const statusSoft = ["#dcfce7", "#dbeafe", "#fef3c7"];
    const statusInk = ["#166534", "#1e40af", "#92400e"];
    for (let r = 0; r < 4; r++) {
      const y = 258 + r * 40;
      const selected = r === freshValue(seed, dataKey, freshIndex, 411, 0, 3);
      fillRound(ctx, 724, y, 204, 34, 8, selected ? accent.soft : "#f8fafc", selected ? accent.main : null, 1);
      fillRound(ctx, 734, y + 11, 12, 12, 3, selected ? accent.main : "#94a3b8");
      const name = rowNames[freshValue(seed, 0, null, 420 + r, 0, rowNames.length - 1)];
      const number = String(freshValue(seed, dataKey, freshIndex, 430 + r, 10, 99)).padStart(2, "0");
      drawText(ctx, `${name} ${number}`, 754, y + 15, 11, 600, INK);
      fillRound(ctx, 754, y + 21, 36 + freshValue(seed, dataKey, freshIndex, 440 + r, 0, 40), 4, 2, "#cbd5e1");
      const status = freshValue(seed, dataKey, freshIndex, 450 + r, 0, 2);
      fillRound(ctx, 888, y + 9, 32, 16, 8, statusSoft[status]);
      drawText(ctx, statusText[status], 904, y + 21, 9, 700, statusInk[status], "center");
    }

    // Bottom pipeline row and status tile.
    fillRound(ctx, 196, 438, 744, 86, 12, "#ffffff", BORDER);
    drawText(ctx, "Pipeline", 212, 460, 12, 700, INK);
    const progress = freshValue(seed, dataKey, freshIndex, 501, 30, 84);
    fillRound(ctx, 212, 474, 360, 10, 5, "#e2e8f0");
    fillRound(ctx, 212, 474, Math.round((360 * progress) / 100), 10, 5, accent.main);
    drawText(ctx, "Queued", 212, 504, 10, 600, MUTED);
    drawText(ctx, `${progress}%`, 572, 504, 10, 700, accent.dark, "right");
    for (let k = 0; k < 7; k++) {
      const h = 10 + freshValue(seed, dataKey, freshIndex, 520 + k, 0, 24);
      fillRound(ctx, 604 + k * 28, 504 - h, 14, h, 3, k % 2 === 0 ? accent.main : accent.soft);
    }
    fillRound(ctx, 832, 452, 108, 70, 10, "#f8fafc", BORDER);
    drawText(ctx, "STATUS", 848, 474, 9, 700, "#94a3b8");
    ctx.beginPath();
    ctx.arc(852, 489, 4, 0, Math.PI * 2);
    ctx.fillStyle = accent.main;
    ctx.fill();
    ctx.restore();
  }

  function paintStaticTile(ctx, seed, code) {
    const accent = pickWorkspaceAccent(seed);
    ctx.save();
    ctx.beginPath();
    ctx.rect(EDIT_RECT.x, EDIT_RECT.y, EDIT_RECT.w, EDIT_RECT.h);
    ctx.clip();
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(EDIT_RECT.x, EDIT_RECT.y, EDIT_RECT.w, EDIT_RECT.h);
    ctx.fillStyle = accent.main;
    ctx.fillRect(EDIT_RECT.x + 8, EDIT_RECT.y + 8, 4, 14);
    drawMono(ctx, "READY", EDIT_RECT.x + 18, EDIT_RECT.y + 20, 11, 700, INK);
    drawMarker(ctx, STATIC_MARKER_POS.x, STATIC_MARKER_POS.y, code);
    ctx.restore();
  }

  function paintEditTile(ctx, seed, index, code) {
    const accent = pickWorkspaceAccent(seed);
    ctx.save();
    ctx.beginPath();
    ctx.rect(EDIT_RECT.x, EDIT_RECT.y, EDIT_RECT.w, EDIT_RECT.h);
    ctx.clip();
    ctx.fillStyle = index % 2 === 0 ? "#ffffff" : "#e8f0fb";
    ctx.fillRect(EDIT_RECT.x, EDIT_RECT.y, EDIT_RECT.w, EDIT_RECT.h);
    ctx.fillStyle = accent.main;
    ctx.fillRect(EDIT_RECT.x + 8, EDIT_RECT.y + 8, 4, 14);
    drawMono(ctx, `FRAME ${String(index).padStart(3, "0")}`, EDIT_RECT.x + 18, EDIT_RECT.y + 20, 10, 700, INK);
    drawMarker(ctx, EDIT_MARKER_POS.x, EDIT_MARKER_POS.y, code);
    ctx.restore();
  }

  function paintDarkBoard(ctx, seed, freshIndex) {
    ctx.save();
    const accent = pickDarkAccent(seed);
    const dataKey = hash32(seed ^ 0x2d3f5a11, freshIndex + 1, 91);

    ctx.fillStyle = "#0b1220";
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = "#0f1b2d";
    ctx.fillRect(0, 0, WIDTH, 56);
    ctx.fillStyle = "#1e2d44";
    ctx.fillRect(0, 56, WIDTH, 1);
    fillRound(ctx, 36, 16, 24, 24, 6, accent.main);
    ctx.fillStyle = "#0b1220";
    ctx.fillRect(44, 24, 8, 8);
    drawText(ctx, "Queue board", 72, 33, 16, 700, "#f1f5f9");
    const headerTabs = ["Board", "Table", "Logs"];
    for (let i = 0; i < headerTabs.length; i++) {
      const x = 260 + i * 78;
      drawText(ctx, headerTabs[i], x, 33, 12, i === 0 ? 700 : 500, i === 0 ? "#f8fafc" : "#7c8ba3");
      if (i === 0) fillRound(ctx, x, 48, 40, 3, 1.5, accent.main);
    }

    drawText(ctx, "Release board", 40, 98, 24, 700, "#f1f5f9");
    drawText(ctx, "Fresh synthetic state per frame", 40, 118, 12, 500, "#8ea0b8");

    const lanes = ["Queued", "In progress", "Done"];
    const laneX = [40, 340, 640];
    const kinds = ["Task", "Item", "Review", "Sync", "Build"];
    const cardHeights = [88, 76, 96];
    for (let lane = 0; lane < 3; lane++) {
      const x = laneX[lane];
      const laneTone = lane === 0 ? accent.main : lane === 1 ? "#f59e0b" : "#22c55e";
      fillRound(ctx, x, 136, 280, 376, 14, "#101c2f", "#1f3048");
      fillRound(ctx, x + 14, 150, 10, 10, 3, laneTone);
      drawText(ctx, lanes[lane], x + 32, 161, 13, 700, "#e2e8f0");
      const count = freshValue(seed, dataKey, freshIndex, 700 + lane, 2, 6);
      fillRound(ctx, x + 232, 144, 34, 20, 10, "#1b2c44");
      drawText(ctx, String(count), x + 249, 158, 10, 700, "#cbd5e1", "center");

      let cardY = 180;
      for (let card = 0; card < 3; card++) {
        const cardH = cardHeights[card];
        const selected = freshValue(seed, dataKey, freshIndex, 720 + lane * 5 + card, 0, 6) === 0;
        fillRound(
          ctx, x + 14, cardY, 252, cardH, 10,
          selected ? "#1c3350" : "#15243a",
          selected ? accent.main : "#263a57",
          selected ? 2 : 1,
        );
        fillRound(ctx, x + 24, cardY + 14, 4, cardH - 28, 2, laneTone);
        const kind = kinds[freshValue(seed, dataKey, freshIndex, 730 + lane * 7 + card, 0, kinds.length - 1)];
        const number = String(freshValue(seed, dataKey, freshIndex, 740 + lane * 7 + card, 10, 99)).padStart(2, "0");
        drawText(ctx, `${kind} ${number}`, x + 40, cardY + 26, 13, 600, "#f1f5f9");
        drawText(ctx, `Synthetic ${lanes[lane].toLowerCase()} row`, x + 40, cardY + 43, 10, 500, "#8ea0b8");
        const pct = freshValue(seed, dataKey, freshIndex, 750 + lane * 7 + card, 15, 95);
        fillRound(ctx, x + 40, cardY + cardH - 22, 194, 8, 4, "#22344e");
        fillRound(ctx, x + 40, cardY + cardH - 22, Math.round((194 * pct) / 100), 8, 4, laneTone);
        drawText(ctx, `${pct}%`, x + 256, cardY + cardH - 15, 9, 600, "#8ea0b8", "right");
        cardY += cardH + 12;
      }
    }
    ctx.restore();
  }

  // ---------- scene rendering ----------

  function renderScroll(run, index) {
    const ctx = run.sourceCtx;
    const vp = SCROLL_VIEWPORT;
    const rowHeight = 48;
    const period = rowHeight * SCROLL_NAMES.length;
    const scrollY = (index * 9) % period;
    const first = -(scrollY % period);
    const accent = pickWorkspaceAccent(run.seed);

    ctx.drawImage(run.baseCanvas, 0, 0);
    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.x, vp.y, vp.w, vp.h);
    ctx.clip();
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(vp.x, vp.y, vp.w, vp.h);

    for (let tile = 0; tile <= 1; tile++) {
      const tileY = first + tile * period;
      for (let r = 0; r < SCROLL_NAMES.length; r++) {
        const y = vp.y + tileY + r * rowHeight;
        if (y >= vp.y + vp.h || y + rowHeight <= vp.y) continue;
        ctx.fillStyle = r % 2 === 0 ? "#ffffff" : "#eef3f9";
        ctx.fillRect(vp.x, y, vp.w, rowHeight);
        ctx.fillStyle = "#dbe4ef";
        ctx.fillRect(vp.x, y + rowHeight - 1, vp.w, 1);
        fillRound(ctx, vp.x + 14, y + 12, 24, 24, 7, r % 3 === 0 ? accent.main : accent.soft);
        ctx.fillStyle = r % 3 === 0 ? "#ffffff" : accent.main;
        ctx.fillRect(vp.x + 20, y + 24, 4, 6);
        ctx.fillRect(vp.x + 26, y + 20, 4, 10);
        ctx.fillRect(vp.x + 32, y + 22, 4, 8);
        const name = SCROLL_NAMES[(r + run.seed) % SCROLL_NAMES.length];
        const number = 100 + (hash32(run.seed, 610 + r, 2) % 900);
        drawText(ctx, `${name} entry ${number}`, vp.x + 50, y + 20, 13, 600, INK);
        drawText(ctx, `Synthetic row ${String(r + 1).padStart(2, "0")} - generated locally`, vp.x + 50, y + 36, 10, 500, MUTED);
        const pct = 20 + (hash32(run.seed, 620 + r, 3) % 76);
        fillRound(ctx, vp.x + 310, y + 18, 110, 8, 4, "#dbe4ef");
        fillRound(ctx, vp.x + 310, y + 18, Math.round((110 * pct) / 100), 8, 4, accent.main);
        fillRound(ctx, vp.x + 432, y + 15, 36, 16, 8, accent.soft);
        drawText(ctx, `${pct}%`, vp.x + 450, y + 26, 9, 700, accent.dark, "center");
      }
    }

    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.strokeRect(vp.x + 0.5, vp.y + 0.5, vp.w - 1, vp.h - 1);
    drawMarker(ctx, SCROLL_MARKER_POS.x, SCROLL_MARKER_POS.y, index & 0xff);
    ctx.restore();
  }

  function paintMotionBackground(run, index) {
    const data = run.motionImage.data;
    const t = index;
    const seed = run.seed;
    const phaseX = t * 13;
    const phaseY = t * 7;
    let offset = 0;
    for (let y = 0; y < HEIGHT; y++) {
      const yTerm = (Math.imul(y + phaseY, 668265263) ^ seed) >>> 0;
      for (let x = 0; x < WIDTH; x++, offset += 4) {
        const h = (Math.imul(x + phaseX, 374761393) ^ yTerm) >>> 0;
        const grain = (h >>> 27) & 31;
        const band = ((x + phaseX + ((y + phaseY) >> 1)) >> 4) & 31;
        const v = (grain * 2 + band + (seed & 7)) & 63;
        const lift = (((x >> 2) ^ (y >> 2) ^ t) & 1) ? 104 : 0;
        data[offset] = 16 + v + lift;
        data[offset + 1] = 28 + ((v + 21) & 63) + lift;
        data[offset + 2] = 40 + ((v + 37) & 63) + lift;
        data[offset + 3] = 255;
      }
    }
    run.sourceCtx.putImageData(run.motionImage, 0, 0);
  }

  function renderMotion(run, index) {
    const ctx = run.sourceCtx;
    const seed = run.seed;
    const t = index;
    const darkAccent = pickDarkAccent(seed);
    const lightAccent = pickWorkspaceAccent(seed);

    paintMotionBackground(run, index);
    ctx.save();

    // Moving dark chart card.
    const ax = 44 + pingPong(t * 9, 480);
    const ay = 70 + pingPong(t * 5 + 40, 240);
    fillRound(ctx, ax, ay, 360, 204, 16, "rgba(11, 18, 32, 0.78)", "rgba(226, 232, 240, 0.35)", 1);
    drawText(ctx, "Motion signal", ax + 24, ay + 34, 14, 700, "#f8fafc");
    drawText(ctx, "Synthetic live chart", ax + 24, ay + 52, 10, 500, "#a8b8cc");
    for (let i = 0; i < 8; i++) {
      const bh = 20 + (hash32(seed, 810 + i, t) % 70);
      const bx = ax + 28 + i * 40;
      fillRound(ctx, bx, ay + 176 - bh, 22, bh, 4, i === t % 8 ? "#ffffff" : darkAccent.main);
    }
    ctx.fillStyle = "rgba(226, 232, 240, 0.35)";
    ctx.fillRect(ax + 24, ay + 178, 312, 1);
    const dotX = ax + 28 + pingPong(t * 14, 286);
    const dotY = ay + 74 + pingPong(t * 5, 52);
    ctx.beginPath();
    ctx.arc(dotX, dotY, 6, 0, Math.PI * 2);
    ctx.fillStyle = "#fbbf24";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dotX, dotY, 10, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(251, 191, 36, 0.6)";
    ctx.lineWidth = 2;
    ctx.stroke();

    // Moving light queue card.
    const bxCard = 652 - pingPong(t * 8, 320);
    const byCard = 326 + pingPong(t * 6 + 30, 70);
    fillRound(ctx, bxCard, byCard, 250, 134, 14, "rgba(248, 250, 252, 0.9)", "rgba(15, 23, 42, 0.18)", 1);
    drawText(ctx, "Queue", bxCard + 18, byCard + 28, 12, 700, INK);
    for (let r = 0; r < 3; r++) {
      const ry = byCard + 48 + r * 28;
      ctx.beginPath();
      ctx.arc(bxCard + 26, ry, 4, 0, Math.PI * 2);
      ctx.fillStyle = lightAccent.main;
      ctx.fill();
      drawText(ctx, `Row 0${r + 1}`, bxCard + 38, ry + 4, 10, 600, INK);
      fillRound(ctx, bxCard + 92, ry - 4, 132, 8, 4, "#dbe4ef");
      const width = 20 + pingPong(t * 5 + r * 37, 112);
      fillRound(ctx, bxCard + 92, ry - 4, Math.min(132, width), 8, 4, lightAccent.main);
    }

    // Synthetic pointer ring.
    const ringX = 80 + pingPong(t * 13 + 20, 800);
    const ringY = 52 + pingPong(t * 9 + 15, 438);
    ctx.beginPath();
    ctx.arc(ringX, ringY, 16, 0, Math.PI * 2);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(ringX, ringY, 7, 0, Math.PI * 2);
    ctx.fillStyle = darkAccent.main;
    ctx.fill();

    drawMarker(ctx, MOTION_MARKER_POS.x, MOTION_MARKER_POS.y, index & 0xff);
    ctx.restore();
  }

  function renderSwitch(run, index) {
    const ctx = run.sourceCtx;
    const page = Math.floor(index / SWITCH_INTERVAL) % 2;
    if (page === 0) paintWorkspaceBase(ctx, run.seed, index);
    else paintDarkBoard(ctx, run.seed, index);
    drawMarker(ctx, SWITCH_MARKER_POS.x, SWITCH_MARKER_POS.y, index & 0xff);
  }

  function renderFrame(run, index) {
    const row = run.rows[index];
    const meta = run.meta[index];
    const ctx = run.sourceCtx;

    if (run.scene === "static") {
      row.inputMs = null;
      ctx.drawImage(run.baseCanvas, 0, 0);
      paintStaticTile(ctx, run.seed, STATIC_MARKER_CODE);
      meta.markerX = STATIC_MARKER_POS.x;
      meta.markerY = STATIC_MARKER_POS.y;
      meta.markerCode = STATIC_MARKER_CODE;
      return;
    }

    // Synthetic scene event proxy: timestamped synchronously before mutating canvas.
    row.inputMs = performance.now();
    const code = index & 0xff;
    if (run.scene === "edit") {
      ctx.drawImage(run.baseCanvas, 0, 0);
      paintEditTile(ctx, run.seed, index, code);
      meta.markerX = EDIT_MARKER_POS.x;
      meta.markerY = EDIT_MARKER_POS.y;
    } else if (run.scene === "scroll") {
      renderScroll(run, index);
      meta.markerX = SCROLL_MARKER_POS.x;
      meta.markerY = SCROLL_MARKER_POS.y;
    } else if (run.scene === "motion") {
      renderMotion(run, index);
      meta.markerX = MOTION_MARKER_POS.x;
      meta.markerY = MOTION_MARKER_POS.y;
    } else {
      renderSwitch(run, index);
      meta.markerX = SWITCH_MARKER_POS.x;
      meta.markerY = SWITCH_MARKER_POS.y;
    }
    meta.markerCode = code;
  }

  // ---------- run lifecycle ----------

  function createRun(scene, seed) {
    const rows = [];
    const meta = [];
    for (let i = 0; i < FRAME_COUNT; i++) {
      const requestedKey = i % KEY_INTERVAL === 0;
      rows.push({
        index: i,
        key: requestedKey,
        bytes: 0,
        inputMs: null,
        submitMs: null,
        encodedMs: null,
        receiptMs: null,
        decodedMs: null,
        drawMs: null,
        presentMs: null,
        markerOk: false,
      });
      meta.push({
        index: i,
        timestampUs: i * FRAME_US,
        requestedKey,
        key: requestedKey,
        encoded: false,
        chunk: null,
        base64: null,
        decodeSubmitted: false,
        decoded: false,
        markerX: 0,
        markerY: 0,
        markerCode: 0,
      });
    }
    return {
      scene,
      seed,
      rows,
      meta,
      done: false,
      error: null,
      closed: false,
      teardown: false,
      submitted: 0,
      encoded: 0,
      presented: 0,
      decodedCount: 0,
      receivedCount: 0,
      nextOffer: 0,
      nextDecode: 0,
      nextDecodeOut: 0,
      pumpingDecode: false,
      presentQueue: [],
      received: new Uint8Array(FRAME_COUNT),
      timers: new Set(),
      rafEntry: null,
      deadlineEntry: null,
      startedAt: 0,
      missingIndex: null,
      encodeFlushed: false,
      decoderFlushStarted: false,
      decoderFlushResolved: false,
      offering: false,
      presenting: false,
      encoder: null,
      decoder: null,
      sourceCanvas: null,
      sourceCtx: null,
      displayCanvas: null,
      displayCtx: null,
      baseCanvas: null,
      motionImage: null,
    };
  }

  function failedRun(code) {
    return {
      done: true,
      error: code,
      rows: [],
      submitted: 0,
      encoded: 0,
      presented: 0,
      closed: true,
      teardown: false,
      timers: new Set(),
      displayCanvas: null,
    };
  }

  function noteError(run, code) {
    if (run && !run.error) run.error = code;
  }

  function closeFrame(frame) {
    if (!frame) return;
    try {
      frame.close();
    } catch (error) {
      // Already closed; nothing else to release.
    }
  }

  function closePipeline(run) {
    if (!run || run.closed) return;
    run.closed = true;
    if (run.timers) {
      for (const entry of run.timers) {
        clearTimeout(entry.id);
        if (typeof entry.resolve === "function") entry.resolve();
      }
      run.timers.clear();
    }
    run.deadlineEntry = null;
    if (run.rafEntry) {
      const entry = run.rafEntry;
      cancelAnimationFrame(entry.id);
      run.rafEntry = null;
      entry.resolve();
    }
    if (run.presentQueue) {
      while (run.presentQueue.length > 0) {
        const item = run.presentQueue.shift();
        closeFrame(item && item.frame);
      }
    }
    if (run.meta) {
      for (const meta of run.meta) {
        meta.chunk = null;
        meta.base64 = null;
      }
    }
    if (run.encoder) {
      try {
        if (run.encoder.state !== "closed") run.encoder.close();
      } catch (error) {
        // Codec was already closing or closed.
      }
    }
    if (run.decoder) {
      try {
        run.decoder.ondequeue = null;
        if (run.decoder.state !== "closed") run.decoder.close();
      } catch (error) {
        // Codec was already closing or closed.
      }
    }
    run.baseCanvas = null;
    run.motionImage = null;
    run.sourceCanvas = null;
    run.sourceCtx = null;
  }

  function teardownRun(run) {
    if (!run) return;
    closePipeline(run);
    if (run.teardown) return;
    run.teardown = true;
    if (run.displayCanvas) {
      try {
        run.displayCanvas.remove();
      } catch (error) {
        // Canvas was already detached.
      }
    }
    run.displayCanvas = null;
    run.displayCtx = null;
  }

  function finishRun(run, errorCode) {
    if (!run || run.done) return;
    if (errorCode && !run.error) run.error = errorCode;
    run.done = true;
    closePipeline(run);
  }

  function failRun(run, code) {
    if (!run || run.done) return;
    finishRun(run, code);
  }

  function delay(run, ms) {
    return new Promise((resolve) => {
      const entry = { id: 0, resolve };
      entry.id = setTimeout(() => {
        run.timers.delete(entry);
        resolve();
      }, Math.max(0, ms));
      run.timers.add(entry);
    });
  }

  async function waitForTime(run, targetMs) {
    while (!run.done) {
      const remaining = targetMs - performance.now();
      // Always yield to a task, even when catching up, so encode callbacks,
      // delivery notifications, and presentation frames keep flowing.
      await delay(run, remaining > 0 ? remaining : 0);
      if (run.done) return;
      if (performance.now() >= targetMs) return;
    }
  }

  function waitForAnimationFrame(run, onFrame) {
    return new Promise((resolve) => {
      const entry = { id: 0, resolve: null };
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        if (run.rafEntry === entry) run.rafEntry = null;
        resolve(value);
      };
      entry.resolve = () => settle(false);
      entry.id = requestAnimationFrame(() => {
        let ok = true;
        if (onFrame) {
          try {
            onFrame();
          } catch (error) {
            ok = false;
          }
        }
        settle(ok);
      });
      run.rafEntry = entry;
    });
  }

  function containsAnnexBSps(bytes) {
    for (let i = 0; i + 3 < bytes.length; i++) {
      if (bytes[i] !== 0 || bytes[i + 1] !== 0) continue;
      let nal = -1;
      if (bytes[i + 2] === 1) nal = i + 3;
      else if (bytes[i + 2] === 0 && bytes[i + 3] === 1) nal = i + 4;
      if (nal >= 0 && nal < bytes.length && (bytes[nal] & 0x1f) === 7) return true;
    }
    return false;
  }

  function bytesToBase64(bytes) {
    const step = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  // ---------- encode / offer pipeline ----------

  function handleEncodedChunk(run, chunk) {
    const outputMs = performance.now();
    if (run.done) return;
    let index = -1;
    try {
      const timestamp = chunk.timestamp;
      if (!Number.isInteger(timestamp) || timestamp % FRAME_US !== 0) {
        failRun(run, "encoded-timestamp-invalid");
        return;
      }
      index = timestamp / FRAME_US;
      if (index < 0 || index >= FRAME_COUNT) {
        failRun(run, "encoded-index-invalid");
        return;
      }
      const meta = run.meta[index];
      const row = run.rows[index];
      if (meta.encoded) {
        failRun(run, "duplicate-encode-output");
        return;
      }
      if (row.submitMs === null) {
        failRun(run, "encoded-before-submit");
        return;
      }
      if (!Number.isInteger(chunk.byteLength) || chunk.byteLength < 0) {
        failRun(run, "encoded-chunk-invalid");
        return;
      }
      if (chunk.byteLength === 0) {
        failRun(run, "empty-encoded-chunk");
        return;
      }
      if (chunk.byteLength > 1048576) {
        failRun(run, "encoded-chunk-too-large");
        return;
      }
      // First and requested frames must be keyframes; extra encoder-selected
      // keyframes are valid, so keep the actual chunk.type.
      const actualKey = chunk.type === "key";
      if ((index === 0 || meta.requestedKey) && !actualKey) {
        failRun(run, "keyframe-missing");
        return;
      }
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      if (index === 0 && !containsAnnexBSps(bytes)) {
        failRun(run, "encoder-not-annexb");
        return;
      }
      meta.key = actualKey;
      meta.encoded = true;
      meta.chunk = chunk;
      meta.base64 = bytesToBase64(bytes);
      row.key = actualKey;
      row.bytes = chunk.byteLength;
      row.encodedMs = outputMs;
      run.encoded += 1;
    } catch (error) {
      if (!run.done) failRun(run, "encode-output-failed");
      return;
    }
    if (run.done) return;
    pumpOffers(run);
    pumpDecode(run);
  }

  async function pumpOffers(run) {
    if (run.offering || run.done) return;
    run.offering = true;
    try {
      while (!run.done && run.nextOffer < FRAME_COUNT) {
        const index = run.nextOffer;
        const meta = run.meta[index];
        if (!meta.encoded) break;
        const payload = meta.base64;
        if (typeof payload !== "string") {
          failRun(run, "offer-payload-missing");
          break;
        }
        const key = meta.key === true;
        meta.base64 = null;
        try {
          await window.offerReteChunk(index, key, payload);
        } catch (error) {
          if (!run.done) failRun(run, "offer-failed");
          break;
        }
        if (run.done) break;
        run.nextOffer += 1;
        // The final receipt can arrive before the last offer returns.
        maybeFinishSuccess(run);
      }
    } finally {
      run.offering = false;
      if (!run.done) maybeFinishSuccess(run);
    }
  }

  // ---------- decode / receive pipeline ----------

  function pumpDecode(run) {
    if (!run || run.done || run.closed || run.pumpingDecode) return;
    if (!run.decoder || run.decoder.state !== "configured") return;
    run.pumpingDecode = true;
    try {
      while (!run.done && !run.closed) {
        if (run.nextDecode >= FRAME_COUNT) break;
        if (run.decoder.decodeQueueSize >= MAX_DECODE_QUEUE) break;
        if (run.presentQueue.length >= MAX_PENDING_PRESENT) break;
        const index = run.nextDecode;
        if (!run.received[index]) break;
        const meta = run.meta[index];
        if (!meta.encoded || !meta.chunk) break;
        const chunk = meta.chunk;
        meta.chunk = null;
        meta.decodeSubmitted = true;
        run.nextDecode += 1;
        try {
          run.decoder.decode(chunk);
        } catch (error) {
          failRun(run, "decoder-submit-failed");
          return;
        }
      }
    } finally {
      run.pumpingDecode = false;
    }
    if (!run.done && !run.closed && run.nextDecode === FRAME_COUNT) startDecoderFlush(run);
  }

  function startDecoderFlush(run) {
    if (run.done || run.closed || run.decoderFlushStarted) return;
    if (!run.decoder || run.decoder.state !== "configured" || run.nextDecode < FRAME_COUNT) return;
    run.decoderFlushStarted = true;
    let flushed;
    try {
      flushed = run.decoder.flush();
    } catch (error) {
      failRun(run, "decoder-flush-failed");
      return;
    }
    Promise.resolve(flushed).then(() => {
      if (run.done || run.closed) return;
      run.decoderFlushResolved = true;
      maybeFinishSuccess(run);
    }, () => {
      if (!run.done && !run.closed) failRun(run, "decoder-flush-failed");
    });
  }

  function handleDecodedFrame(run, frame) {
    if (run.done) {
      closeFrame(frame);
      return;
    }
    try {
      const timestamp = frame.timestamp;
      if (!Number.isInteger(timestamp) || timestamp % FRAME_US !== 0) {
        closeFrame(frame);
        failRun(run, "decoded-timestamp-invalid");
        return;
      }
      const index = timestamp / FRAME_US;
      if (index < 0 || index >= FRAME_COUNT) {
        closeFrame(frame);
        failRun(run, "decoded-index-invalid");
        return;
      }
      const meta = run.meta[index];
      const row = run.rows[index];
      if (index !== run.nextDecodeOut) {
        closeFrame(frame);
        failRun(run, "decoded-index-mismatch");
        return;
      }
      if (timestamp !== meta.timestampUs) {
        closeFrame(frame);
        failRun(run, "decoded-timestamp-mismatch");
        return;
      }
      if (!meta.decodeSubmitted || meta.decoded) {
        closeFrame(frame);
        failRun(run, "decoded-frame-unexpected");
        return;
      }
      if (frame.displayWidth !== WIDTH || frame.displayHeight !== HEIGHT) {
        closeFrame(frame);
        failRun(run, "decoded-size-mismatch");
        return;
      }
      meta.decoded = true;
      run.nextDecodeOut += 1;
      run.decodedCount += 1;
      row.decodedMs = performance.now();
      if (run.presentQueue.length >= MAX_PENDING_PRESENT) {
        closeFrame(frame);
        failRun(run, "decoded-queue-overflow");
        return;
      }
      run.presentQueue.push({ frame, index });
    } catch (error) {
      closeFrame(frame);
      if (!run.done) failRun(run, "decode-output-failed");
      return;
    }
    if (run.done) return;
    pumpPresentation(run);
  }

  function pumpPresentation(run) {
    if (run.presenting || run.done) return;
    run.presenting = true;
    (async () => {
      try {
        while (!run.done) {
          const item = run.presentQueue.shift();
          if (!item) break;
          const frame = item.frame;
          const index = item.index;
          const meta = run.meta[index];
          const row = run.rows[index];
          // drawStage: 1 drawn, 2 draw failed, 3 marker read failed.
          let drawStage = 0;
          let markerMismatch = false;
          try {
            // Draw inside one rAF, then await the following rAF for a full paint
            // opportunity. presentMs marks that later rAF, not physical display.
            const drew = await waitForAnimationFrame(run, () => {
              try {
                run.displayCtx.drawImage(frame, 0, 0);
                row.drawMs = performance.now();
                drawStage = 1;
                const markerOk = checkMarker(run.displayCtx, meta.markerX, meta.markerY, meta.markerCode);
                row.markerOk = markerOk;
                if (!markerOk) markerMismatch = true;
              } catch (error) {
                drawStage = drawStage === 1 ? 3 : 2;
              }
            });
            closeFrame(frame);
            if (run.done) break;
            if (markerMismatch) {
              failRun(run, "marker-mismatch");
              break;
            }
            if (drawStage === 2) {
              failRun(run, "draw-failed");
              break;
            }
            if (drawStage === 3) {
              failRun(run, "marker-read-failed");
              break;
            }
            if (!drew || drawStage !== 1) {
              failRun(run, "draw-failed");
              break;
            }
            // Next draw only starts in its own rAF, so no frame overwrites the
            // canvas during this paint opportunity.
            await waitForAnimationFrame(run);
            if (run.done) break;
            row.presentMs = performance.now();
            run.presented += 1;
            pumpDecode(run);
            maybeFinishSuccess(run);
          } finally {
            closeFrame(frame);
          }
        }
      } finally {
        run.presenting = false;
        if (!run.done) maybeFinishSuccess(run);
      }
    })().catch(() => {
      run.presenting = false;
      if (!run.done) failRun(run, "presentation-failed");
    });
  }

  function maybeFinishSuccess(run) {
    if (run.done || !run.encodeFlushed || !run.decoderFlushResolved) return;
    if (run.submitted !== FRAME_COUNT || run.encoded !== FRAME_COUNT || run.presented !== FRAME_COUNT) return;
    if (run.nextOffer !== FRAME_COUNT || run.nextDecode !== FRAME_COUNT || run.nextDecodeOut !== FRAME_COUNT) return;
    if (run.presentQueue.length !== 0) return;
    finishRun(run, null);
  }

  // ---------- frame generation ----------

  async function awaitFirstKeyframeFlush(run) {
    if (run.done || run.closed) return false;
    let timerEntry = null;
    let settled = false;
    let timedOut = false;
    let flushError = null;
    let resolveWait = null;
    const wait = new Promise((resolve) => {
      resolveWait = resolve;
    });
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timerEntry) {
        clearTimeout(timerEntry.id);
        run.timers.delete(timerEntry);
        timerEntry = null;
      }
      resolveWait();
    };
    timerEntry = { id: 0, resolve: finish };
    timerEntry.id = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      finish();
    }, FIRST_KEY_FLUSH_TIMEOUT_MS);
    run.timers.add(timerEntry);
    let flushPromise = null;
    try {
      flushPromise = Promise.resolve(run.encoder.flush());
      flushPromise.then(finish, (error) => {
        if (!settled) flushError = error || new Error("encoder flush failed");
        finish();
      });
      await wait;
    } catch (error) {
      flushError = error;
    } finally {
      if (timerEntry) {
        clearTimeout(timerEntry.id);
        run.timers.delete(timerEntry);
        timerEntry = null;
      }
      if (flushPromise) flushPromise.catch(() => {});
    }
    if (run.done || run.closed) return false;
    if (timedOut) {
      failRun(run, "first-key-timeout");
      return false;
    }
    if (flushError) {
      failRun(run, "encoder-flush-failed");
      return false;
    }
    if (!run.meta[0].encoded || run.meta[0].key !== true || run.encoded < 1) {
      failRun(run, "missing-frames");
      return false;
    }
    return true;
  }

  async function generateRun(run) {
    const periodMs = 1000 / FPS;
    let nextTargetMs = run.startedAt;
    for (let index = 0; index < FRAME_COUNT; index++) {
      if (run.done) return;
      await waitForTime(run, nextTargetMs);
      if (run.done) return;
      if (!run.encoder || run.encoder.state !== "configured") {
        failRun(run, "encoder-not-configured");
        return;
      }
      if (run.encoder.encodeQueueSize >= MAX_ENCODE_QUEUE) {
        failRun(run, "encoder-queue-limit");
        return;
      }
      const frameStart = performance.now();
      renderFrame(run, index);
      if (run.done) return;
      let frame;
      try {
        frame = new VideoFrame(run.sourceCanvas, {
          timestamp: index * FRAME_US,
          duration: FRAME_US,
        });
      } catch (error) {
        failRun(run, "frame-create-failed");
        return;
      }
      const submitMs = performance.now();
      run.rows[index].submitMs = submitMs;
      try {
        run.encoder.encode(frame, { keyFrame: index % KEY_INTERVAL === 0 });
      } catch (error) {
        closeFrame(frame);
        if (error && error.name === "QuotaExceededError") failRun(run, "encoder-quota");
        else failRun(run, "encode-failed");
        return;
      }
      closeFrame(frame);
      run.submitted += 1;
      if (index === 0) {
        if (run.done) return;
        const firstKeyFlushed = await awaitFirstKeyframeFlush(run);
        if (!firstKeyFlushed || run.done) return;
        nextTargetMs = performance.now() + periodMs;
      } else {
        nextTargetMs = frameStart + periodMs;
      }
    }
    if (run.done) return;
    try {
      await run.encoder.flush();
    } catch (error) {
      if (!run.done) failRun(run, "encoder-flush-failed");
      return;
    }
    if (run.done) return;
    run.encodeFlushed = true;
    let missingIndex = null;
    for (let i = 0; i < FRAME_COUNT; i++) {
      if (typeof run.rows[i].encodedMs !== "number") {
        missingIndex = i;
        break;
      }
    }
    run.missingIndex = missingIndex;
    if (run.encoded !== FRAME_COUNT) {
      failRun(run, "missing-frames");
      return;
    }
    pumpOffers(run);
    pumpDecode(run);
    maybeFinishSuccess(run);
  }

  function scheduleDeadline(run) {
    const entry = { id: 0, resolve: null };
    entry.id = setTimeout(() => {
      run.timers.delete(entry);
      if (run.deadlineEntry === entry) run.deadlineEntry = null;
      if (run.done) return;
      let code = run.error;
      if (!code) {
        if (run.receivedCount === FRAME_COUNT && run.decodedCount < FRAME_COUNT) code = "decoder-overload";
        else if (run.submitted < FRAME_COUNT || run.encoded < FRAME_COUNT || run.presented < FRAME_COUNT) code = "missing-frames";
        else code = "deadline-exceeded";
      }
      finishRun(run, code);
    }, DEADLINE_MS);
    run.deadlineEntry = entry;
    run.timers.add(entry);
  }

  // ---------- setup ----------

  async function setupRun(run) {
    if (!window.isSecureContext) {
      noteError(run, "insecure-context");
      return false;
    }
    if (typeof window.VideoEncoder !== "function" || typeof window.VideoDecoder !== "function") {
      noteError(run, "webcodecs-unavailable");
      return false;
    }
    if (typeof window.offerReteChunk !== "function") {
      noteError(run, "offer-binding-missing");
      return false;
    }
    if (typeof window.requestAnimationFrame !== "function") {
      noteError(run, "raf-unavailable");
      return false;
    }

    let selected = null;
    try {
      for (const codec of CODEC_CANDIDATES) {
        const encoderConfig = {
          codec,
          width: WIDTH,
          height: HEIGHT,
          bitrate: BITRATE,
          framerate: FPS,
          latencyMode: "quality",
          avc: { format: "annexb" },
        };
        const decoderConfig = {
          codec,
          codedWidth: WIDTH,
          codedHeight: HEIGHT,
          optimizeForLatency: true,
        };
        const [encoderSupport, decoderSupport] = await Promise.all([
          VideoEncoder.isConfigSupported(encoderConfig),
          VideoDecoder.isConfigSupported(decoderConfig),
        ]);
        if (run.done || run.closed) return false;
        if (encoderSupport && encoderSupport.supported && decoderSupport && decoderSupport.supported) {
          selected = { encoderConfig, decoderConfig };
          break;
        }
      }
    } catch (error) {
      noteError(run, "codec-probe-failed");
      return false;
    }
    if (!selected) {
      noteError(run, "codec-unsupported");
      return false;
    }
    if (run.done || run.closed) return false;

    try {
      if (!document.body) {
        noteError(run, "document-body-missing");
        return false;
      }
      document.body.style.margin = "0";
      document.body.style.background = "#0b1220";

      run.sourceCanvas = document.createElement("canvas");
      run.sourceCanvas.width = WIDTH;
      run.sourceCanvas.height = HEIGHT;
      run.sourceCtx = run.sourceCanvas.getContext("2d", { alpha: false });

      run.displayCanvas = document.createElement("canvas");
      run.displayCanvas.width = WIDTH;
      run.displayCanvas.height = HEIGHT;
      run.displayCanvas.style.cssText = "display:block;width:960px;height:540px;background:#0b1220";
      run.displayCtx = run.displayCanvas.getContext("2d", { alpha: false, willReadFrequently: true });
      if (!run.sourceCtx || !run.displayCtx) {
        noteError(run, "canvas-context-unavailable");
        return false;
      }
      run.displayCtx.fillStyle = "#0b1220";
      run.displayCtx.fillRect(0, 0, WIDTH, HEIGHT);
      document.body.appendChild(run.displayCanvas);

      if (run.scene === "static" || run.scene === "edit" || run.scene === "scroll") {
        run.baseCanvas = document.createElement("canvas");
        run.baseCanvas.width = WIDTH;
        run.baseCanvas.height = HEIGHT;
        const baseCtx = run.baseCanvas.getContext("2d", { alpha: false });
        if (!baseCtx) {
          noteError(run, "canvas-context-unavailable");
          return false;
        }
        paintWorkspaceBase(baseCtx, run.seed, null);
      }
      if (run.scene === "motion") run.motionImage = run.sourceCtx.createImageData(WIDTH, HEIGHT);
    } catch (error) {
      noteError(run, "canvas-setup-failed");
      return false;
    }

    try {
      run.encoder = new VideoEncoder({
        output: (chunk) => handleEncodedChunk(run, chunk),
        error: (error) => {
          if (!run.done) {
            failRun(run, error && error.name === "QuotaExceededError" ? "encoder-quota" : "encoder-error");
          }
        },
      });
      run.decoder = new VideoDecoder({
        output: (frame) => handleDecodedFrame(run, frame),
        error: (error) => {
          if (!run.done) {
            failRun(run, error && error.name === "QuotaExceededError" ? "decoder-overload" : "decoder-error");
          }
        },
      });
      run.decoder.ondequeue = () => {
        if (!run.done && !run.closed) pumpDecode(run);
      };
      run.encoder.configure(selected.encoderConfig);
      run.decoder.configure(selected.decoderConfig);
    } catch (error) {
      noteError(run, "codec-configure-failed");
      return false;
    }
    return true;
  }

  // ---------- public contract ----------

  async function startReteScene(options) {
    stopReteScene();
    const scene = options && typeof options === "object" ? options.scene : undefined;
    if (!SCENES.includes(scene)) {
      currentRun = failedRun("invalid-scene");
      return false;
    }
    const seed = normalizeSeed(options.seed);
    if (seed === null) {
      currentRun = failedRun("invalid-seed");
      return false;
    }
    const run = createRun(scene, seed);
    currentRun = run;
    let ready = false;
    try {
      ready = await setupRun(run);
    } catch (error) {
      noteError(run, "setup-failed");
      ready = false;
    }
    if (!ready) {
      if (!run.done) finishRun(run, run.error || "setup-failed");
      teardownRun(run);
      return false;
    }
    if (run.done || run.closed) return false;

    run.startedAt = performance.now();
    scheduleDeadline(run);
    void generateRun(run).catch(() => {
      if (!run.done) failRun(run, "internal-error");
    });
    return true;
  }

  function receivedReteChunk(index) {
    const run = currentRun;
    if (!run || run.done) return false;
    if (!Number.isInteger(index) || index < 0 || index >= FRAME_COUNT) {
      noteError(run, "invalid-receipt-index");
      return false;
    }
    if (!run.received || run.received[index]) {
      noteError(run, "duplicate-receipt");
      return false;
    }
    run.received[index] = 1;
    run.receivedCount += 1;
    run.rows[index].receiptMs = performance.now();
    pumpDecode(run);
    return true;
  }

  function readReteScene() {
    const run = currentRun;
    if (!run) {
      return {
        done: true,
        error: null,
        rows: [],
        submitted: 0,
        encoded: 0,
        presented: 0,
        missingIndex: null,
        encodeFlushed: false,
      };
    }
    return {
      done: run.done === true,
      error: run.error || null,
      rows: run.rows.map((row) => ({
        index: row.index,
        key: row.key,
        bytes: row.bytes,
        inputMs: row.inputMs,
        submitMs: row.submitMs,
        encodedMs: row.encodedMs,
        receiptMs: row.receiptMs,
        decodedMs: row.decodedMs,
        drawMs: row.drawMs,
        presentMs: row.presentMs,
        markerOk: row.markerOk,
      })),
      submitted: run.submitted,
      encoded: run.encoded,
      presented: run.presented,
      missingIndex: Number.isInteger(run.missingIndex) ? run.missingIndex : null,
      encodeFlushed: run.encodeFlushed === true,
    };
  }

  function stopReteScene() {
    const run = currentRun;
    if (!run) return;
    if (!run.done) finishRun(run, "stopped");
    teardownRun(run);
  }

  window.startReteScene = startReteScene;
  window.receivedReteChunk = receivedReteChunk;
  window.readReteScene = readReteScene;
  window.stopReteScene = stopReteScene;
})();
