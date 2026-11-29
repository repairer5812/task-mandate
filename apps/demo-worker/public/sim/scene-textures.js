// Canvas labels and mandate paper. Keeps scene.js under the module size cap.

import * as THREE from "three";

export const SIGN_GLYPHS = "민원실 (모의) 123번 창구 번호표 위임장 (만료) 철회됨";

export function loadPretendardForSigns() {
  if (typeof document === "undefined" || !document.fonts || typeof document.fonts.load !== "function") {
    return Promise.resolve();
  }
  return Promise.all([document.fonts.load("800 46px Pretendard"), document.fonts.load("800 46px Pretendard", SIGN_GLYPHS)]).catch(() => {});
}

export function createLabelMaterial(text, w, h, bg, fg, size, border = "") {
  const canvas = document.createElement("canvas");
  canvas.width = w * 4;
  canvas.height = h * 4;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (border) {
    ctx.strokeStyle = border;
    ctx.lineWidth = 24;
    ctx.strokeRect(12, 12, canvas.width - 24, canvas.height - 24);
  }
  ctx.fillStyle = fg;
  ctx.font = `800 ${size * 4}px Pretendard, "Noto Sans KR", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, canvas.width / 2, canvas.height / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return new THREE.MeshBasicMaterial({ map: texture });
}

function canvas2d(w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  return { canvas, ctx };
}

function materialFromCanvas(canvas, transparent) {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return new THREE.MeshBasicMaterial({ map: texture, transparent, alphaTest: transparent ? 0.25 : 0, side: THREE.DoubleSide });
}

function paintFresh(ctx, w, h) {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "#8b1538";
  ctx.lineWidth = 14;
  ctx.strokeRect(16, 16, w - 32, h - 32);
  ctx.fillStyle = "#8b1538";
  ctx.font = '800 54px Pretendard, "Noto Sans KR", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("위임장", w / 2, h / 2);
}

function paintRevoked(ctx, w, h) {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "#8b1538";
  ctx.lineWidth = 14;
  ctx.strokeRect(16, 16, w - 32, h - 32);
  ctx.fillStyle = "#8b1538";
  ctx.font = '800 48px Pretendard, "Noto Sans KR", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("위임장", w / 2, h * 0.36);
  ctx.save();
  ctx.translate(w / 2, h * 0.66);
  ctx.rotate(-0.55);
  ctx.strokeStyle = "#8b1538";
  ctx.lineWidth = 8;
  ctx.strokeRect(-92, -32, 184, 64);
  ctx.beginPath();
  ctx.moveTo(-104, 40);
  ctx.lineTo(104, -40);
  ctx.stroke();
  ctx.fillStyle = "#8b1538";
  ctx.font = '800 34px Pretendard, "Noto Sans KR", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("철회됨", 0, 2);
  ctx.restore();
}

const TORN = [
  [36, 48],
  [78, 28],
  [120, 44],
  [168, 22],
  [214, 40],
  [236, 92],
  [220, 140],
  [240, 188],
  [228, 236],
  [196, 268],
  [150, 250],
  [108, 272],
  [64, 248],
  [28, 210],
  [42, 160],
  [22, 112],
  [34, 70],
];

function traceTorn(ctx) {
  ctx.beginPath();
  ctx.moveTo(TORN[0][0], TORN[0][1]);
  for (let i = 1; i < TORN.length; i++) ctx.lineTo(TORN[i][0], TORN[i][1]);
  ctx.closePath();
}

function paintExpired(ctx, w, h) {
  traceTorn(ctx);
  const wash = ctx.createLinearGradient(0, 0, w, h);
  wash.addColorStop(0, "#d8c49a");
  wash.addColorStop(1, "#c3a875");
  ctx.fillStyle = wash;
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.fillStyle = "rgba(74, 48, 22, 0.38)";
  const spots = [
    [70, 80, 11],
    [180, 96, 7],
    [92, 168, 13],
    [168, 190, 8],
    [130, 230, 6],
    [200, 150, 9],
  ];
  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i];
    ctx.beginPath();
    ctx.ellipse(spot[0], spot[1], spot[2], spot[2] * 0.72, 0.4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = "rgba(92, 64, 32, 0.55)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(48, 60);
  ctx.lineTo(210, 250);
  ctx.moveTo(40, 150);
  ctx.quadraticCurveTo(130, 176, 220, 132);
  ctx.stroke();
  ctx.fillStyle = "rgba(92, 64, 38, 0.78)";
  ctx.font = '800 46px Pretendard, "Noto Sans KR", sans-serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("위임장", w / 2, h * 0.42);
  ctx.font = '700 30px Pretendard, "Noto Sans KR", sans-serif';
  ctx.fillText("(만료)", w / 2, h * 0.58);
  ctx.restore();
}

export function createMandateMaterial(style) {
  const { canvas, ctx } = canvas2d(256, 320);
  if (style === "expired") {
    paintExpired(ctx, 256, 320);
    return materialFromCanvas(canvas, true);
  }
  if (style === "revoked") paintRevoked(ctx, 256, 320);
  else paintFresh(ctx, 256, 320);
  return materialFromCanvas(canvas, false);
}
