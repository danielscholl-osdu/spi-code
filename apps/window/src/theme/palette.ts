// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export type Appearance = "light" | "dark";

const HEX_PATTERN = /^#?[0-9a-f]{6}$/i;

function hexToSrgb(hex: string): [number, number, number] {
  const h = hex.trim().replace(/^#/, "");
  if (!HEX_PATTERN.test(h)) throw new Error(`invalid hex color: ${JSON.stringify(hex)}`);
  return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

const srgbToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;

function linearRgb(hex: string): [number, number, number] {
  const [r, g, b] = hexToSrgb(hex);
  return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = linearRgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two hex colors (order-independent). */
export function wcagContrast(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

// Machado, Oliveira & Fernandes (2009), severity 1.0 in linear RGB.
const CVD_MATRICES = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
} as const;
type CvdKind = keyof typeof CVD_MATRICES;

const clamp01 = (c: number): number => Math.max(0, Math.min(1, c));

function simulateCvd(hex: string, kind: CvdKind): [number, number, number] {
  const [r, g, b] = linearRgb(hex);
  const m = CVD_MATRICES[kind];
  return [
    clamp01(m[0][0] * r + m[0][1] * g + m[0][2] * b),
    clamp01(m[1][0] * r + m[1][1] * g + m[1][2] * b),
    clamp01(m[2][0] * r + m[2][1] * g + m[2][2] * b),
  ];
}

// CIELAB (D65) from linear RGB, for CIE76 delta E.
function linearToLab([r, g, b]: [number, number, number]): [number, number, number] {
  const x = 0.4124564 * r + 0.3575761 * g + 0.1804375 * b;
  const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
  const z = 0.0193339 * r + 0.119192 * g + 0.9503041 * b;
  const f = (t: number): number => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const [fx, fy, fz] = [f(x / 0.95047), f(y), f(z / 1.08883)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function deltaE(a: string, b: string, kind?: CvdKind): number {
  const la = linearToLab(kind ? simulateCvd(a, kind) : linearRgb(a));
  const lb = linearToLab(kind ? simulateCvd(b, kind) : linearRgb(b));
  return Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
}

/** Worst CIE76 separation under red/green colour-vision deficiencies. */
export function minimumCvdDistance(a: string, b: string): number {
  return Math.min(deltaE(a, b, "protan"), deltaE(a, b, "deutan"));
}
