/*{
  "DESCRIPTION": "Slow clouds of two colors, for a background behind a text",
  "CREDIT": "Studio Hub",
  "ISFVSN": "2",
  "CATEGORIES": ["Generator"],
  "INPUTS": [
    { "NAME": "colorA", "LABEL": "Color 1", "TYPE": "color", "DEFAULT": [0.03, 0.07, 0.20, 1.0] },
    { "NAME": "colorB", "LABEL": "Color 2", "TYPE": "color", "DEFAULT": [0.16, 0.50, 0.85, 1.0] },
    { "NAME": "speed", "LABEL": "Speed", "TYPE": "float", "MIN": 0.0, "MAX": 2.0, "DEFAULT": 0.3 },
    { "NAME": "size", "LABEL": "Size", "TYPE": "float", "MIN": 0.2, "MAX": 4.0, "DEFAULT": 1.0 },
    { "NAME": "contrast", "LABEL": "Contrast", "TYPE": "float", "MIN": 0.0, "MAX": 1.0, "DEFAULT": 0.5 }
  ]
}*/

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 cell = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(cell), hash(cell + vec2(1.0, 0.0)), f.x), mix(hash(cell + vec2(0.0, 1.0)), hash(cell + vec2(1.0, 1.0)), f.x), f.y);
}

float clouds(vec2 p) {
  float sum = 0.0;
  float part = 0.5;
  for (int i = 0; i < 5; i++) {
    sum += part * noise(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p;
    part *= 0.5;
  }
  return sum;
}

void main() {
  vec2 p = (isf_FragNormCoord - 0.5) * vec2(RENDERSIZE.x / RENDERSIZE.y, 1.0) * 3.0 / size;
  float t = TIME * speed;
  vec2 drift = vec2(clouds(p + t * 0.20), clouds(p + vec2(5.2, 1.3) - t * 0.15));
  float v = clouds(p + 2.0 * drift + vec2(t * 0.10, 0.0));
  float edge = mix(0.5, 0.08, contrast);
  gl_FragColor = mix(colorA, colorB, smoothstep(0.5 - edge, 0.5 + edge, v));
}
