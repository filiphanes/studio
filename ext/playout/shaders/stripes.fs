/*{
  "DESCRIPTION": "Moving stripes, a grid or dots in two colors",
  "CREDIT": "Studio Hub",
  "ISFVSN": "2",
  "CATEGORIES": ["Generator"],
  "INPUTS": [
    { "NAME": "pattern", "LABEL": "Pattern", "TYPE": "long", "VALUES": [0, 1, 2], "LABELS": ["Stripes", "Grid", "Dots"], "DEFAULT": 0 },
    { "NAME": "front", "LABEL": "Color 1", "TYPE": "color", "DEFAULT": [0.95, 0.95, 0.95, 1.0] },
    { "NAME": "back", "LABEL": "Color 2", "TYPE": "color", "DEFAULT": [0.10, 0.10, 0.12, 1.0] },
    { "NAME": "count", "LABEL": "Count", "TYPE": "float", "MIN": 1.0, "MAX": 60.0, "DEFAULT": 12.0 },
    { "NAME": "share", "LABEL": "Width", "TYPE": "float", "MIN": 0.0, "MAX": 1.0, "DEFAULT": 0.5 },
    { "NAME": "angle", "LABEL": "Angle", "TYPE": "float", "MIN": -180.0, "MAX": 180.0, "DEFAULT": 45.0 },
    { "NAME": "speed", "LABEL": "Speed", "TYPE": "float", "MIN": -5.0, "MAX": 5.0, "DEFAULT": 0.5 }
  ]
}*/

void main() {
  float a = radians(angle);
  vec2 p = (isf_FragNormCoord - 0.5) * vec2(RENDERSIZE.x / RENDERSIZE.y, 1.0);
  p = mat2(cos(a), sin(a), -sin(a), cos(a)) * p * count;
  p.x -= TIME * speed;
  // The distance from the middle of a cell, and the width of a pixel in it, for an edge without steps.
  vec2 d = abs(fract(p) - 0.5) * 2.0;
  float px = 2.0 * count / RENDERSIZE.y;
  float on;
  if (pattern == 0) on = smoothstep(share + px, share - px, d.x);
  else if (pattern == 1) on = max(smoothstep(1.0 - share - px, 1.0 - share + px, d.x), smoothstep(1.0 - share - px, 1.0 - share + px, d.y));
  else on = smoothstep(share + px, share - px, length(d));
  gl_FragColor = mix(back, front, on);
}
