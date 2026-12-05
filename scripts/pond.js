// scripts/pond.js — Koi pond behind the page.
//
// The water surface is a small wave simulation. Fish, the pointer and clicks disturb it.
// Everything under the surface (pond floor, pebbles, fish and their shadows) is drawn first,
// then bent and lit through the ripples. Lily pads float on top. A click on empty water
// drops a food pellet that nearby fish come and eat. The paper and project pictures are
// drawn under the water too. The profile photo is not: ripples would bend the face, so it
// stays above the surface on a small island that the pond puts under it.
//
// Plain WebGL2, no libraries. The canvas stays hidden until its first frame is drawn, so
// without WebGL2 (or float render targets) the page keeps its plain background.
(function () {
  'use strict';

  const canvas = document.querySelector('.pond');
  if (!canvas) return;

  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power'
  });
  if (!gl) return;
  // The wave simulation renders into half-float textures.
  if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const SCROLL = reducedMotion ? 0 : 1;   // the pond scrolls with the page; with motion off it stays put
  const SIM_HZ = 120;              // simulation steps per second, whatever the display rate
  const MAX_SPLATS = 32;
  const MAX_PADS = 8;
  const MAX_PELLETS = 6;
  const JOINTS = 16;               // spine points per fish
  const RIBBON = 0.15;             // half-width of a fish's mesh strip, as a fraction of its length
  const FISH_VERTS = JOINTS * 2 + 24;
  const TAU = Math.PI * 2;

  // ── Shaders ────────────────────────────────────────────────────────────────

  const FULLSCREEN_VS = `#version 300 es
    out vec2 vUv;
    void main() {
      vUv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
      gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
    }`;

  const NOISE = `
    float hash(ivec2 p) {
      uint n = uint(p.x) * 73856093u ^ uint(p.y) * 19349663u;
      n ^= n >> 16; n *= 0x7feb352du; n ^= n >> 15; n *= 0x846ca68bu; n ^= n >> 16;
      return float(n >> 8) / 16777216.0;
    }
    float vnoise(vec2 p) {
      ivec2 i = ivec2(floor(p));
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + ivec2(1, 0)), u.x),
                 mix(hash(i + ivec2(0, 1)), hash(i + ivec2(1, 1)), u.x), u.y);
    }
    float fbm(vec2 p) {
      float sum = 0.0, amp = 0.5;
      for (int k = 0; k < 4; k++) {
        sum += amp * vnoise(p);
        p = p * 2.03 + 17.0;
        amp *= 0.5;
      }
      return sum / 0.9375;
    }`;

  // The island under the profile photo. Distances are in pond px, negative on land.
  // islandCore is the land around the photo without its beach, islandOutline adds the beach,
  // and islandShore is the slightly uneven edge that is drawn.
  const ISLAND = `
    uniform vec4 uIsland;       // the photo: centre x, y and half width, half height; no size when there is no island
    uniform vec4 uIslandLook;   // the photo's corner radius, width of the land around it, seed, size of the beach (0 for none)
    float islandCore(vec2 l) {
      float rim = uIslandLook.y, beach = uIslandLook.w;
      // Where there is a beach there is also a little more land below and to the right.
      vec2 more = vec2(0.20, 0.12) * beach;
      float radius = uIslandLook.x + rim + 0.30 * beach;
      vec2 q = abs(l - more) - (uIsland.zw + rim + more) + radius;
      return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
    }
    // 1 toward the photo's lower right corner, falling to 0 a third of the way round from it.
    float islandSwell(vec2 l) {
      vec2 u = l / uIsland.zw;
      float s = smoothstep(0.35, 1.0, dot(u, vec2(0.8, 0.6)) / max(length(u), 1.0e-4));
      return s * s;
    }
    float islandOutline(vec2 p) {
      if (uIsland.z <= 0.0) return 1.0e4;
      vec2 l = p - uIsland.xy;
      // Where there is room for a beach, the shore swells out toward the lower right.
      return islandCore(l) - (uIslandLook.w > 0.0 ? 1.05 * uIslandLook.w * islandSwell(l) : 0.0);
    }`;
  const ISLAND_SHORE = `
    float islandShore(vec2 p) {
      float d = islandOutline(p);
      if (d > 110.0) return d;
      // Gentle bulges and bays, placed from the photo's centre so they stay put on the island.
      // The beach wanders more than the narrow land around the photo.
      vec2 l = p - uIsland.xy;
      vec2 q = l / 92.0 + uIslandLook.z;
      float wander = (vnoise(q) - 0.5) * 2.0 + (vnoise(q * 2.6 + 9.0) - 0.5) * 0.6;
      float onBeach = clamp(islandCore(l) / max(1.2 * uIslandLook.w, 1.0), 0.0, 1.0);
      return d - (0.20 * uIslandLook.y + 0.14 * uIslandLook.w * onBeach) * wander;
    }`;

  // What stands on the island, for the final pass: grass, rocks, shrubs and trees, all seen
  // from above and lit from the upper left.
  const ISLAND_ART = `
    // Grass covers the island and stops short of the shore: the sand is a narrow strip all
    // round and widens into a beach where the shore swells out. Negative on the grass; its
    // edge wanders a little.
    float islandLawn(vec2 l, float shore) {
      float sand = 0.36 * uIslandLook.y + (uIslandLook.w > 0.0 ? 0.70 * uIslandLook.w * islandSwell(l) : 0.0);
      return shore + sand + 5.0 * (vnoise(l / 34.0 + 7.0) - 0.5);
    }

    // A rock at d = 0, about r across: negative inside its uneven outline.
    float rockEdge(vec2 d, float r, float turn) {
      float c = cos(turn), s = sin(turn);
      vec2 q = vec2(d.x * c + d.y * s, (d.y * c - d.x * s) * 1.28);
      float a = atan(q.y, q.x);
      return length(q) - r * (1.0 + 0.09 * sin(3.0 * a + turn * 5.0) + 0.05 * sin(5.0 * a + turn * 11.0));
    }

    // The rock itself and the shadow it throws on whatever it stands on.
    vec3 rock(vec3 col, vec2 d, float r, float turn, float tone, float aa) {
      if (dot(d, d) > 4.0 * r * r) return col;
      col *= 1.0 - 0.28 * smoothstep(0.40 * r, -0.25 * r, rockEdge(d - vec2(0.24, 0.36) * r, r, turn));
      float edge = rockEdge(d, r, turn);
      float lit = clamp(0.5 + 0.55 * dot(d, LIGHT) / r, 0.0, 1.0);
      vec3 face = tone * mix(vec3(0.800, 0.820, 0.870), vec3(1.080, 1.085, 1.100), lit);
      face = mix(face, vec3(0.940, 0.945, 0.952), 0.25 * smoothstep(0.50 * r, 0.0, length(d - LIGHT * 0.30 * r)));
      face *= 1.0 - 0.10 * smoothstep(-0.30 * r, 0.0, edge);
      return mix(col, face, smoothstep(aa, -aa, edge));
    }

    // The outline of a tree's crown seen from above, its trunk at d = 0: round, about size
    // in radius, with a few soft bumps. Negative inside.
    float crownEdge(vec2 d, float size, float seed) {
      float a = atan(d.y, d.x);
      return length(d) - size * (0.93 + 0.05 * sin(6.0 * a + seed) + 0.035 * sin(10.0 * a + seed * 2.7));
    }

    // A tree or shrub and the shadow it throws. The crown is a dome: a paler patch set
    // toward the light, and a brighter cap on that.
    vec3 tree(vec3 col, vec2 d, float size, float seed, vec3 dark, vec3 pale, float aa) {
      if (dot(d, d) > 3.2 * size * size) return col;
      col *= mix(vec3(1.0), vec3(0.775, 0.790, 0.850), 0.80 * smoothstep(0.20 * size, -0.12 * size, crownEdge(d - vec2(0.22, 0.32) * size, size, seed)));
      float edge = crownEdge(d, size, seed);
      float upper = crownEdge(d - LIGHT * 0.20 * size, 0.68 * size, seed + 2.0);
      float cap = crownEdge(d - LIGHT * 0.37 * size, 0.36 * size, seed + 4.0);
      float soft = max(aa, 0.05 * size);
      vec3 leaf = dark * (1.0 - 0.10 * smoothstep(-0.20 * size, 0.0, edge));
      leaf *= 1.0 - 0.09 * smoothstep(0.14 * size, 0.0, upper) * step(0.0, upper);
      leaf = mix(leaf, mix(dark, pale, 0.55), smoothstep(soft, -soft, upper));
      leaf = mix(leaf, pale, smoothstep(soft, -soft, cap));
      return mix(col, leaf, smoothstep(aa, -aa, edge));
    }
`;

  // One step of the wave equation. Each texel holds height (r), velocity (g) and the
  // curvature of the height field (b), which the final pass uses to light the ripples.
  const SIM_FS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uPrev;
    uniform vec2 uTexel;
    uniform vec2 uPondSize;
    uniform vec4 uSplat[${MAX_SPLATS}];   // x, y, radius (pond px), push
    uniform int uSplatCount;
    uniform vec4 uPad[${MAX_PADS}];       // x, y, radius (pond px)
    uniform int uPadCount;
    out vec4 outColor;
    ${ISLAND}
    void main() {
      vec4 c = texture(uPrev, vUv);
      vec2 e = uTexel;
      float side = texture(uPrev, vUv + vec2(-e.x, 0.0)).r + texture(uPrev, vUv + vec2(e.x, 0.0)).r
                 + texture(uPrev, vUv + vec2(0.0, -e.y)).r + texture(uPrev, vUv + vec2(0.0, e.y)).r;
      float corner = texture(uPrev, vUv + vec2(-e.x, -e.y)).r + texture(uPrev, vUv + vec2(e.x, -e.y)).r
                   + texture(uPrev, vUv + vec2(-e.x, e.y)).r + texture(uPrev, vUv + vec2(e.x, e.y)).r;
      // Nine-point Laplacian: rounder rings than the usual four-neighbour version.
      float lap = (4.0 * side + corner - 20.0 * c.r) / 6.0;
      float v = c.g + 0.62 * lap;

      vec2 p = vUv * uPondSize;
      for (int i = 0; i < uSplatCount; i++) {
        vec2 d = p - uSplat[i].xy;
        v += uSplat[i].w * exp(-dot(d, d) / (uSplat[i].z * uSplat[i].z));
      }

      // Waves die out slowly everywhere, quickly at the edges (so nothing bounces back
      // off the sides of the screen), under lily pads and where they run up the island.
      float damping = 0.9945;
      float edge = min(min(p.x, uPondSize.x - p.x), min(p.y, uPondSize.y - p.y));
      damping *= mix(0.94, 1.0, smoothstep(0.0, 45.0, edge));
      for (int i = 0; i < uPadCount; i++) {
        damping *= mix(0.95, 1.0, smoothstep(uPad[i].z * 0.55, uPad[i].z * 1.02, distance(p, uPad[i].xy)));
      }
      damping *= mix(0.55, 1.0, smoothstep(-5.0, 3.0, islandOutline(p)));
      v *= damping;
      outColor = vec4((c.r + v) * 0.9996, v, lap, 1.0);
    }`;

  // The pond floor, drawn once per resize into a texture: soft cloudy mottling and pebbles.
  const FLOOR_FS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform vec2 uPondSize;
    uniform float uSeed;
    out vec4 outColor;
    ${NOISE}
    void main() {
      vec2 p = vUv * uPondSize;
      float broad = fbm(p / 340.0 + uSeed);
      float fine = fbm(p / 120.0 + uSeed * 1.7 + 40.0);
      float cloud = smoothstep(0.30, 0.72, broad * 0.78 + fine * 0.22);
      vec3 col = mix(vec3(0.842, 0.860, 0.885), vec3(0.950, 0.957, 0.967), cloud);

      // Pebbles: at most one per grid cell, so only the neighbouring cells need checking.
      const float CELL = 190.0;
      ivec2 cell = ivec2(floor(p / CELL));
      for (int oy = -1; oy <= 1; oy++) {
        for (int ox = -1; ox <= 1; ox++) {
          ivec2 c = cell + ivec2(ox, oy);
          if (hash(c + ivec2(11, 3)) > 0.46) continue;
          vec2 centre = (vec2(c) + vec2(hash(c + ivec2(71, 0)), hash(c + ivec2(0, 113)))) * CELL;
          float size = hash(c + ivec2(201, 7));
          float radius = mix(5.0, 17.0, size * size);
          float angle = hash(c + ivec2(5, 307)) * 3.14159;
          float stretch = mix(1.2, 1.8, hash(c + ivec2(409, 9)));
          vec2 d = p - centre;
          vec2 r = vec2(d.x * cos(angle) + d.y * sin(angle), (d.y * cos(angle) - d.x * sin(angle)) * stretch);
          vec2 rs = r - vec2(3.0, 4.0);
          float shadow = smoothstep(5.0, -4.0, length(rs) - radius);
          float body = smoothstep(2.2, -2.2, length(r) - radius);
          float tone = mix(0.74, 0.83, hash(c + ivec2(33, 77)));
          vec3 stone = vec3(tone, tone + 0.012, tone + 0.035) * (1.0 + 0.06 * smoothstep(radius, -radius, r.x + r.y));
          col *= 1.0 - 0.10 * shadow;
          col = mix(col, stone, body * 0.78);
        }
      }
      outColor = vec4(col, 1.0);
    }`;

  // Start of the underwater picture: the floor texture for the part of the pond in view,
  // darkened where lily pads and the island cast a shadow, with the island's sand running
  // out a little way under the shallows.
  const BASE_FS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uFloor;
    uniform vec2 uRes;
    uniform vec2 uPondSize;
    uniform vec2 uView;
    uniform vec4 uPad[${MAX_PADS}];
    uniform int uPadCount;
    out vec4 outColor;
    ${NOISE}
    ${ISLAND}
    ${ISLAND_SHORE}
    void main() {
      vec2 pond = vUv * uRes + uView;
      vec3 col = texture(uFloor, pond / uPondSize).rgb;
      float shade = 0.0;
      float shore = islandShore(pond);
      float rim = uIslandLook.y;
      if (shore < 3.5 * rim) {
        // The floor rises to the island: clear water over pale sand, clearest in a band
        // close to the shore.
        float deep = smoothstep(3.4 * rim, 1.2 * rim, shore);
        float shallow = smoothstep(1.55 * rim, 1.2 * rim, shore);
        col = mix(col, vec3(0.720, 0.885, 0.905), 0.34 * deep);
        col = mix(col, vec3(0.735, 0.905, 0.900), 0.46 * shallow);
        col = mix(col, vec3(0.945, 0.930, 0.850), 0.70 * smoothstep(0.55 * rim, 0.0, shore));
        shade = 0.8 * smoothstep(12.0, -8.0, islandShore(pond - vec2(6.0, 9.0)));
      }
      for (int i = 0; i < uPadCount; i++) {
        float d = distance(pond, uPad[i].xy + vec2(11.0, 15.0)) - uPad[i].z;
        shade = max(shade, smoothstep(10.0, -10.0, d));
      }
      col *= mix(vec3(1.0), vec3(0.80, 0.83, 0.87), shade);
      outColor = vec4(col, 1.0);
    }`;

  // A paper or project picture lying in the pond: a rounded rectangle, a little washed
  // out by the water above it, with a soft shadow on the floor beneath.
  const TILE_VS = `#version 300 es
    uniform vec4 uQuad;      // x, y, width, height of the area to draw, in screen px
    uniform vec2 uRes;
    out vec2 vPos;
    void main() {
      vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
      vPos = uQuad.xy + corner * uQuad.zw;
      gl_Position = vec4(vPos / uRes * 2.0 - 1.0, 0.0, 1.0);
    }`;

  const TILE_FS = `#version 300 es
    precision highp float;
    in vec2 vPos;
    uniform sampler2D uImage;
    uniform vec4 uTile;      // x, y, width, height of the picture, in screen px
    uniform vec4 uCrop;      // part of the image shown: u offset, u span, v offset, v span
    uniform vec4 uLook;      // corner radius, wash, dimming, 1 when drawing the shadow
    uniform float uShow;     // 0 to 1 as the picture fades in
    uniform vec3 uFog;
    out vec4 outColor;
    void main() {
      vec2 halfSize = uTile.zw * 0.5;
      vec2 q = abs(vPos - uTile.xy - halfSize) - halfSize + uLook.x;
      float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uLook.x;   // distance to the rounded edge
      if (uLook.w > 0.5) {
        outColor = vec4(0.20, 0.25, 0.33, 0.22 * uShow * smoothstep(16.0, -12.0, d));
        return;
      }
      vec2 uv = (vPos - uTile.xy) / uTile.zw;
      vec3 col = texture(uImage, uCrop.xz + uv * uCrop.yw).rgb;
      col = mix(col, vec3(1.0), 0.30 * smoothstep(-3.5, 0.0, d));          // pale rim, like a print's border
      col = mix(col, uFog, uLook.y);
      col = mix(col, vec3(0.50, 0.54, 0.60), uLook.z);
      outColor = vec4(col, uShow * smoothstep(1.0, -1.0, d));
    }`;

  const FISH_VS = `#version 300 es
    layout(location = 0) in vec2 aPos;   // pond px
    layout(location = 1) in vec2 aUv;
    uniform vec2 uRes;
    uniform vec2 uView;
    uniform vec2 uOffset;
    out vec2 vUv;
    void main() {
      vUv = aUv;
      gl_Position = vec4((aPos - uView + uOffset) / uRes * 2.0 - 1.0, 0.0, 1.0);
    }`;

  // A fish is a strip of triangles along its spine (uKind 0) plus four fin quads (uKind 1).
  // The strip is wider than the fish; this shader cuts the silhouette out of it, so the
  // outline, the markings and the tail all bend with the spine.
  const FISH_FS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform int uKind;
    uniform float uShadow;
    uniform vec3 uBase;
    uniform vec3 uPatch;
    uniform vec3 uFin;
    uniform vec3 uFog;
    uniform vec4 uLook;      // seed, patch cut-off, fog amount, opacity
    out vec4 outColor;
    ${NOISE}

    // Half-width of the body at u (0 = nose, 1 = tail tip), in strip units.
    float bodyWidth(float u) {
      float nose = sqrt(max(1.0 - pow(1.0 - min(u / 0.30, 1.0), 2.0), 0.0));
      float t = clamp((u - 0.30) / 0.50, 0.0, 1.0);
      float trunk = 1.0 - 0.74 * t * t * (3.0 - 2.0 * t);
      return 0.787 * (u < 0.30 ? nose : trunk);
    }

    void main() {
      float alpha;
      vec3 col;
      if (uKind == 0) {
        float u = vUv.x, v = vUv.y;
        float softV = uShadow > 0.5 ? 0.30 : max(fwidth(v) * 1.4, 0.02);
        float softU = uShadow > 0.5 ? 0.04 : max(fwidth(u) * 1.4, 0.002);
        float w = bodyWidth(u);
        float body = smoothstep(softV, -softV, abs(v) - w) * (1.0 - smoothstep(0.80, 0.90, u));

        // Tail fin: fans out from the tail root and ends in a shallow fork.
        float ft = clamp((u - 0.76) / 0.24, 0.0, 1.0);
        float finWidth = 0.205 + 0.68 * pow(ft, 0.75) * (1.0 - 0.14 * ft);
        float across = abs(v) / max(finWidth, 0.001);
        float trailing = 1.0 - 0.12 * (1.0 - pow(min(across, 1.0), 1.5));
        float fin = smoothstep(softV, -softV, abs(v) - finWidth)
                  * smoothstep(softU, -softU, u - trailing) * step(0.76, u);

        // Markings and a little roundness: lighter along the back, darker toward the flanks.
        float marking = smoothstep(uLook.y - 0.05, uLook.y + 0.05, fbm(vec2(u * 4.6, v * 1.1) + uLook.x));
        vec3 skin = mix(uBase, uPatch, marking);
        float roundness = sqrt(max(1.0 - pow(v / max(w, 0.001), 2.0), 0.0));
        skin *= mix(0.62, 1.06, roundness);
        skin += 0.07 * exp(-pow(v / max(w * 0.30, 0.001), 2.0));
        float dorsal = smoothstep(0.07, 0.02, abs(v)) * smoothstep(0.30, 0.36, u) * (1.0 - smoothstep(0.58, 0.66, u));
        skin *= 1.0 - 0.22 * dorsal;

        vec3 finCol = uFin * (0.86 + 0.14 * sin(across * 9.0));
        alpha = max(body, fin * 0.58);
        col = mix(finCol, skin, body);
      } else {
        float x = vUv.x, y = vUv.y;
        float soft = uShadow > 0.5 ? 0.35 : max(fwidth(y) * 1.4, 0.03);
        float profile = sin(3.14159 * pow(x, 0.62)) * (1.0 - 0.22 * x);
        alpha = smoothstep(soft, -soft, abs(y) - profile) * mix(0.66, 0.36, x);
        col = uFin * (0.88 + 0.12 * sin(y * 7.0 * (0.4 + x)));
      }
      if (uShadow > 0.5) {
        outColor = vec4(vec3(0.20, 0.25, 0.33), alpha * 0.26 * uLook.w);
      } else {
        outColor = vec4(mix(col, uFog, uLook.z), alpha * uLook.w);
      }
    }`;

  // Final pass: look through the surface. Ripple slopes bend the underwater picture,
  // their curvature brightens and darkens it, and red and blue are bent a little apart
  // so the ripple edges pick up faint colour. Lily pads and food sit on top.
  const COMPOSITE_FS = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uScene;
    uniform sampler2D uWater;
    uniform vec2 uRes;
    uniform vec2 uPondSize;
    uniform vec2 uSimSize;
    uniform vec2 uView;
    uniform float uTime;
    uniform float uPx;                    // device px per CSS px
    uniform float uCell;                  // CSS px per simulation cell
    uniform vec4 uPad[${MAX_PADS}];       // x, y, radius (pond px), rotation
    uniform int uPadCount;
    uniform vec4 uPellet[${MAX_PELLETS}]; // x, y, radius (pond px), opacity
    uniform int uPelletCount;
    out vec4 outColor;
    ${NOISE}
    ${ISLAND}
    ${ISLAND_SHORE}

    const vec2 LIGHT = vec2(-0.55, -0.83);   // where the light comes from: up and to the left

    // A gentle swell that is always there, so still water never looks frozen.
    const vec3 SWELL[3] = vec3[3](
      vec3(0.0331, 0.62, 0.0036),            // wavenumber, direction (radians), slope
      vec3(0.0483, 2.35, 0.0028),
      vec3(0.0242, 4.30, 0.0040));
    ${ISLAND_ART}

    void main() {
      vec2 px = vec2(vUv.x, 1.0 - vUv.y) * uRes;
      vec2 pond = px + uView;
      vec2 suv = pond / uPondSize;
      vec2 e = 1.0 / uSimSize;

      vec4 water = texture(uWater, suv);
      vec2 slope = vec2(
        texture(uWater, suv + vec2(e.x, 0.0)).r - texture(uWater, suv - vec2(e.x, 0.0)).r,
        texture(uWater, suv + vec2(0.0, e.y)).r - texture(uWater, suv - vec2(0.0, e.y)).r) / (2.0 * uCell);
      vec2 rippleSlope = slope;
      float swellCurve = 0.0;
      for (int k = 0; k < 3; k++) {
        vec2 dir = vec2(cos(SWELL[k].y), sin(SWELL[k].y));
        float phase = dot(dir, pond) * SWELL[k].x + uTime * SWELL[k].x * 24.0 + float(k) * 2.1;
        slope += SWELL[k].z * dir * cos(phase);
        swellCurve -= SWELL[k].z * SWELL[k].x * sin(phase);
      }

      // Refraction, with red bent a little less and blue a little more than green.
      vec2 bend = clamp(slope * 440.0, -16.0, 16.0);
      vec3 scene = vec3(
        texture(uScene, (px + bend * 0.78) / uRes).r,
        texture(uScene, (px + bend) / uRes).g,
        texture(uScene, (px + bend * 1.22) / uRes).b);

      // Light gathered or spread by the curvature of the surface, sampled apart per channel.
      vec2 fringe = clamp(rippleSlope * 900.0, -4.0, 4.0) / uPondSize;
      vec3 curve = vec3(texture(uWater, suv - fringe).b, water.b, texture(uWater, suv + fringe).b);
      vec3 light = 1.0 - 36.0 * curve / (uCell * uCell);
      light = mix(vec3(dot(light, vec3(0.3333))), light, 1.5);       // deepen the colour split
      light = clamp(light - 6.4 * swellCurve, 0.74, 1.22);
      float emboss = dot(rippleSlope, LIGHT) * 13.0 + dot(slope - rippleSlope, LIGHT) * 3.0;

      vec3 col = scene * light + emboss;
      col = mix(col, vec3(0.955, 0.962, 0.972), 0.07);

      for (int i = 0; i < uPelletCount; i++) {
        float d = distance(pond, uPellet[i].xy);
        col *= 1.0 - 0.16 * uPellet[i].w * smoothstep(uPellet[i].z + 5.0, uPellet[i].z, distance(pond, uPellet[i].xy + vec2(2.0, 3.0)));
        col = mix(col, vec3(0.56, 0.47, 0.37), uPellet[i].w * smoothstep(uPellet[i].z + 0.8, uPellet[i].z - 0.8, d));
      }

      for (int i = 0; i < uPadCount; i++) {
        vec2 q = (pond - uPad[i].xy) / uPad[i].z;
        float r = length(q);
        if (r > 1.35) continue;
        float a = mod(atan(q.y, q.x) - uPad[i].w + 3.14159, 6.28318) - 3.14159;   // angle from the notch
        float rim = 1.0 + 0.030 * sin(a * 5.0 + uPad[i].w * 3.0) + 0.016 * sin(a * 11.0 + uPad[i].w);
        float aa = 1.2 / (uPad[i].z * uPx);
        float inside = smoothstep(rim + aa, rim - aa, r);
        // The slit: a narrow wedge from the rim almost to the centre.
        float wedge = smoothstep(0.13 - aa / max(r, 0.05), 0.13 + aa / max(r, 0.05), abs(a));
        inside *= mix(1.0, wedge, smoothstep(0.05, 0.16, r));

        vec3 leaf = mix(vec3(0.640, 0.745, 0.690), vec3(0.520, 0.640, 0.585), smoothstep(0.15, 1.0, r));
        float veins = smoothstep(0.10, 0.0, abs(sin(a * 6.5))) * smoothstep(0.08, 0.35, r) * (1.0 - smoothstep(0.80, 1.0, r));
        leaf += 0.045 * veins;
        leaf += 0.05 * smoothstep(1.0, -1.0, dot(q, -LIGHT));
        leaf = mix(leaf, vec3(0.80, 0.86, 0.81), smoothstep(0.075, 0.035, r));
        leaf *= 1.0 - 0.10 * smoothstep(0.90, 1.0, r);

        // Thin dark line where the pad meets the water.
        float contact = smoothstep(1.22, 1.0, length(q - vec2(0.05, 0.07)));
        col *= 1.0 - 0.10 * contact * (1.0 - inside);
        col = mix(col, leaf, inside);
      }

      // The island, seen from above: sand at the water's edge, damp where the water reaches
      // it, grass over the rest, a few rocks and shrubs, and a small grove on the beach where
      // there is one. A lace of foam lies along the shore and small waves come in to meet it.
      float shore = islandShore(pond);
      if (shore < 30.0) {
        vec2 isle = pond - uIsland.xy;
        float rim = uIslandLook.y, beach = uIslandLook.w;
        float aa = 0.75 / uPx;
        bool roomy = rim > 14.0;                                    // wide enough for rocks and shrubs
        if (max(abs(isle.x) - uIsland.z, abs(isle.y) - uIsland.w) < -uIslandLook.x - 1.0) {
          col = vec3(0.580, 0.718, 0.578);                          // under the photo
        } else {
          if (shore < 16.0) {
            vec2 rise = vec2(islandShore(pond + vec2(1.5, 0.0)), islandShore(pond + vec2(0.0, 1.5))) - shore;
            float facing = dot(rise / max(length(rise), 1.0e-4), LIGHT);          // 1 where the shore faces the light
            float drift = vnoise(isle / 26.0 + vec2(uTime * 0.11, -uTime * 0.07));

            // The water is a little darker against the bank. Foam lies on the shore itself,
            // and one faint line further out comes in, brightens and fades.
            col *= 1.0 - (0.05 + 0.07 * (0.5 - 0.5 * facing)) * smoothstep(9.0, 0.0, shore);
            float lace = smoothstep(-0.5, 0.6, shore) * smoothstep(2.0 + 2.4 * drift, 0.8 + 2.0 * drift, shore);
            float tide = fract(uTime * 0.16 + 1.7 * vnoise(isle / 85.0 + 4.0));
            float wave = smoothstep(1.3, 0.0, abs(shore - mix(13.0, 3.5, tide))) * sin(3.14159 * tide);
            col = mix(col, vec3(0.985, 0.990, 0.994), max(0.90 * lace, 0.40 * wave));

            vec3 land = vec3(0.957, 0.925, 0.845) * (0.985 + 0.030 * fbm(isle / 30.0 + uIslandLook.z));
            land += 0.014 * (hash(ivec2(floor(pond * uPx))) - 0.5);
            float damp = smoothstep(-min(4.5 + 2.5 * drift, 0.45 * rim), -0.8, shore);
            land = mix(land, vec3(0.850, 0.792, 0.672), 0.74 * damp);
            land *= 1.0 + 0.035 * facing * smoothstep(-16.0, -3.0, shore);       // the bank catches the light
            // Where the beach is wide, two faint lines left by higher water.
            float marks = smoothstep(1.0, 0.0, abs(shore + 9.5 + 2.5 * drift)) + 0.7 * smoothstep(1.0, 0.0, abs(shore + 16.0 + 3.5 * vnoise(isle / 21.0 + 2.0)));
            land *= 1.0 - 0.055 * marks * (beach > 0.0 ? smoothstep(0.25, 0.7, islandSwell(isle)) : 0.0);

            float lawn = islandLawn(isle, shore);
            if (lawn < 5.0) {
              // The turf stands a little above the sand: it shades the sand on the side away
              // from the light, and its own edge is bright toward the light and dark away
              // from it.
              vec2 lee = vec2(1.6, 2.3);
              float behind = islandLawn(isle - lee, islandShore(pond - lee));
              land *= 1.0 - 0.20 * smoothstep(1.5, -1.5, behind);
              vec3 grass = mix(vec3(0.545, 0.690, 0.560), vec3(0.625, 0.755, 0.615), fbm(isle / 34.0 + 11.0));
              grass *= 0.982 + 0.036 * vnoise(isle / 2.4 + 5.0);
              grass *= 1.0 - 0.11 * clamp((lawn - behind) / 2.8, -1.0, 1.0) * smoothstep(-2.6, -0.4, lawn);
              land = mix(land, grass, smoothstep(aa, -aa, lawn));
            }
            col = mix(col, land, smoothstep(aa, -aa, shore));
          }

          vec3 dark = vec3(0.270, 0.455, 0.370), pale = vec3(0.520, 0.705, 0.540);   // leaves in shade and in the light
          if (roomy) {
            // Rocks where the shore turns the lower left and upper right corners, and a low
            // shrub on the grass beside each group.
            float turn = 0.2929 * (uIslandLook.x + rim + 0.30 * beach);   // how far a rounded corner cuts in
            float unit = rim / 20.0;
            vec2 sw = vec2(-(uIsland.z + rim) + turn, uIsland.w + rim + 0.24 * beach - turn);
            vec2 ne = vec2(uIsland.z + rim + 0.40 * beach - turn, -(uIsland.w + rim) + turn);
            col = rock(col, isle - sw, 8.2 * unit, 0.5, 0.690, aa);
            col = rock(col, isle - sw - vec2(13.5, 7.5) * unit, 5.2 * unit, 2.1, 0.745, aa);
            col = rock(col, isle - sw - vec2(-8.5, -13.0) * unit, 3.6 * unit, 1.2, 0.650, aa);
            col = rock(col, isle - ne - vec2(1.0, -1.0) * unit, 6.4 * unit, 2.6, 0.715, aa);
            col = rock(col, isle - ne - vec2(11.0, 8.0) * unit, 3.8 * unit, 0.3, 0.660, aa);
            col = tree(col, isle - sw - vec2(24.0, 6.0) * unit, 6.6 * unit, 0.3, dark, pale, aa);
            col = tree(col, isle - ne - vec2(-4.0, 13.0) * unit, 7.4 * unit, 0.9, dark, pale, aa);
          }
          if (beach > 0.0) {
            // Two round trees on the beach, stirring a little in the air.
            vec2 corner = isle - uIsland.zw;                          // from the photo's lower right corner
            float stir = 0.35 * sin(uTime * 0.6);
            col = tree(col, corner - vec2(0.74 * beach, -0.56 * beach), 0.46 * beach, 0.5 + stir, dark, pale, aa);
            col = tree(col, corner - vec2(-0.30 * beach, 1.02 * beach), 0.38 * beach, 0.1 - stir, dark, pale, aa);
          }
        }
      }

      // A touch of noise keeps the soft gradients from banding.
      float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
      outColor = vec4(col + grain / 255.0, 1.0);
    }`;

  // ── GL plumbing ────────────────────────────────────────────────────────────

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  function link(vertexSource, fragmentSource) {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program));
    }
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(program, i).name.replace(/\[0\]$/, '');
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program: program, uniforms: uniforms };
  }

  function makeTarget(width, height, internalFormat, type) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RGBA, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!complete) throw new Error('render target not supported');
    return { texture: texture, framebuffer: framebuffer, width: width, height: height };
  }

  function freeTarget(target) {
    if (!target) return;
    gl.deleteTexture(target.texture);
    gl.deleteFramebuffer(target.framebuffer);
  }

  function drawInto(target) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.framebuffer : null);
    gl.viewport(0, 0, target ? target.width : canvas.width, target ? target.height : canvas.height);
  }

  function bindTexture(unit, texture) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  }

  let simProgram, floorProgram, baseProgram, tileProgram, fishProgram, compositeProgram;
  let fishVao, fishBuffer;
  let scene = null, floor = null, simRead = null, simWrite = null;

  function setupGl() {
    simProgram = link(FULLSCREEN_VS, SIM_FS);
    floorProgram = link(FULLSCREEN_VS, FLOOR_FS);
    baseProgram = link(FULLSCREEN_VS, BASE_FS);
    tileProgram = link(TILE_VS, TILE_FS);
    fishProgram = link(FISH_VS, FISH_FS);
    compositeProgram = link(FULLSCREEN_VS, COMPOSITE_FS);
    fishVao = gl.createVertexArray();
    fishBuffer = gl.createBuffer();
    gl.bindVertexArray(fishVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, fishBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
    scene = floor = simRead = simWrite = null;
  }

  // ── Small maths ────────────────────────────────────────────────────────────

  // Seeded generator, so the pond is laid out the same way each time the window is resized.
  let randomState = (Math.random() * 4294967296) >>> 0;
  const pondSeed = randomState;
  function random() {
    randomState = (randomState + 0x6D2B79F5) >>> 0;
    let t = randomState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function rand(a, b) { return a + random() * (b - a); }
  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
  function wrapAngle(a) { return a - TAU * Math.round(a / TAU); }

  // Smooth one-dimensional noise in [0, 1], used to make the fish wander.
  function latticeValue(n) {
    let x = Math.imul(n ^ 0x9E3779B9, 0x85EBCA6B);
    x ^= x >>> 13;
    x = Math.imul(x, 0xC2B2AE35);
    x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  }
  function noise(t) {
    const i = Math.floor(t), f = t - i;
    const u = f * f * (3 - 2 * f);
    return latticeValue(i) * (1 - u) + latticeValue(i + 1) * u;
  }

  // ── Pond contents ──────────────────────────────────────────────────────────

  let W = 0, H = 0, P = 0, dpr = 1;      // canvas size, pond height (CSS px), pixel density
  let cell = 2;                          // CSS px per simulation cell
  let viewY = 0;
  let time = 0;
  let fish = [], pads = [], pellets = [], rings = [];
  let pointerSplats = [];
  let mesh = new Float32Array(0);

  const LOOKS = [
    { base: [0.13, 0.14, 0.16], patch: [0.13, 0.14, 0.16], cut: 2.00, fin: [0.22, 0.23, 0.26] },   // charcoal
    { base: [0.90, 0.91, 0.92], patch: [0.17, 0.18, 0.21], cut: 0.52, fin: [0.90, 0.91, 0.93] },   // white, dark patches
    { base: [0.46, 0.49, 0.54], patch: [0.29, 0.31, 0.35], cut: 0.56, fin: [0.56, 0.59, 0.64] },   // slate
    { base: [0.17, 0.18, 0.21], patch: [0.78, 0.80, 0.82], cut: 0.62, fin: [0.30, 0.31, 0.35] },   // dark, pale patches
    { base: [0.84, 0.86, 0.89], patch: [0.84, 0.86, 0.89], cut: 2.00, fin: [0.90, 0.92, 0.94] },   // pale
    { base: [0.25, 0.27, 0.31], patch: [0.25, 0.27, 0.31], cut: 2.00, fin: [0.36, 0.38, 0.42] }    // graphite
  ];
  const FOG = [0.90, 0.915, 0.935];

  // Fins: a pair behind the head and a smaller pair halfway down, angled back. Positions and
  // sizes are fractions of the fish's length; `body` is how far out from the spine they start.
  const FINS = [
    { at: 0.25, length: 0.215, width: 0.080, angle: 1.00, body: 0.74 },
    { at: 0.53, length: 0.125, width: 0.046, angle: 0.72, body: 0.50 }
  ];

  // Lays the spine out straight behind the head.
  function straighten(f) {
    const seg = f.length / (JOINTS - 1);
    for (let i = 0; i < JOINTS; i++) {
      f.jx[i] = f.rx[i] = f.x - Math.cos(f.heading) * seg * i;
      f.jy[i] = f.ry[i] = f.y - Math.sin(f.heading) * seg * i;
    }
  }

  function makeFish(index, count) {
    const depth = count > 1 ? 0.12 + 0.76 * ((index * 0.618) % 1) : 0.4;
    const length = clamp(W * 0.052, 54, 88) * rand(0.84, 1.2) * (1 - 0.12 * depth);
    const f = {
      look: LOOKS[index % LOOKS.length], depth: depth, length: length,
      x: rand(0.08, 0.92) * W, y: currentView() + rand(0.06, 0.94) * H, heading: rand(0, TAU),
      speed: length * 0.3, turn: 0, phase: rand(0, TAU), wander: rand(0, 500), seed: rand(0, 60),
      burst: 0, flee: 0, hurry: 0, gait: 0.5, nextRing: 1 + 5 * Math.random(),
      jx: new Float32Array(JOINTS), jy: new Float32Array(JOINTS),
      rx: new Float32Array(JOINTS), ry: new Float32Array(JOINTS)
    };
    for (let tries = 0; tries < 8 && islandDistance(f.x, f.y) < f.length; tries++) {
      f.x = rand(0.08, 0.92) * W;
      f.y = currentView() + rand(0.06, 0.94) * H;
    }
    straighten(f);
    return f;
  }

  // A fish left far behind by scrolling reappears just off screen, on the side it was on,
  // and swims back into view.
  function rejoin(f) {
    const above = f.y < viewY;
    f.x = (0.1 + 0.8 * Math.random()) * W;
    f.y = clamp(above ? viewY - 50 - 110 * Math.random() : viewY + H + 50 + 110 * Math.random(), 0, P);
    f.heading = (above ? 1 : -1) * Math.PI / 2 + (Math.random() - 0.5) * 1.2;
    f.turn = 0;
    f.hurry = 1;
    straighten(f);
  }

  function populate() {
    // Enough fish for one screenful; they keep to the part of the pond that is in view.
    const wanted = clamp(Math.round(W * H / 190000), 3, 8);
    while (fish.length > wanted) fish.pop();
    while (fish.length < wanted) fish.push(makeFish(fish.length, wanted));
    for (let i = 0; i < fish.length; i++) {
      fish[i].x = clamp(fish[i].x, 0, W);
      fish[i].y = clamp(fish[i].y, 0, P);
    }
    // Deepest first, so fish nearer the surface are drawn over the ones below.
    fish.sort(function (a, b) { return b.depth - a.depth; });
    mesh = new Float32Array(fish.length * FISH_VERTS * 4);
  }

  // ── The island ─────────────────────────────────────────────────────────────
  // The profile photo stays in the page, sharp and above the water. The pond puts an island
  // under it: grass and a strip of sand showing around the photo, shallows and a shadow
  // around that, and where the window is wide enough a beach with a few trees. Waves die on
  // its shore, fish swim around it and lily pads keep clear of it.

  let island = null;
  const ISLAND_SEED = 4.7;   // picks the shape of the shore; the same on every visit

  function findIsland() {
    const frame = document.querySelector('.page .hero-photo');
    if (!frame) return;
    island = {
      frame: frame, beside: document.querySelector('.page .hero-text'),
      x: 0, y: 0, pw: 0, ph: 0, radius: 0, rim: 0, beach: 0, nextLap: 2
    };
  }

  // Where the island is, from where the photo is on the page: x, y is the photo's centre in the
  // pond and pw, ph half its size. `view` is how far the pond is scrolled.
  function measureIsland(view) {
    if (!island) return;
    const box = island.frame.getBoundingClientRect();
    if (!box.width || !box.height) { island.pw = island.ph = 0; return; }
    // Land shows all round the photo. How much depends on the room beside it: the window's
    // edges, and the text when that sits alongside the photo.
    let room = 0.6 * Math.min(box.left, W - box.right);
    if (island.beside) {
      const text = island.beside.getBoundingClientRect();
      if (text.bottom > box.top && text.top < box.bottom && text.right <= box.left) room = Math.min(room, 0.42 * (box.left - text.right));
    }
    island.rim = clamp(room, 6, 20);
    island.x = box.left + box.width / 2;
    island.y = box.top + view + box.height / 2;
    island.pw = box.width / 2;
    island.ph = box.height / 2;
    // A beach swells out to the lower right where the window is wide enough to leave open
    // water beyond it: its shore ends up about one and a half beach sizes past the rim.
    island.beach = clamp((0.62 * (W - box.right) - island.rim) / 1.45, 0, 40);
    if (island.beach < 18) island.beach = 0;      // too small to hold its trees
  }

  // The photo's own rounded corners, which narrow layouts round less.
  function measureIslandCorners() {
    if (island) island.radius = parseFloat(getComputedStyle(island.frame).borderTopLeftRadius) || 0;
  }

  // The island's outline as the shaders draw it (islandOutline there), without the wandering
  // shore: px from the edge, negative on land. lx, ly are measured from the photo's centre.
  function islandOutline(lx, ly) {
    const rim = island.rim, beach = island.beach;
    const moreX = 0.20 * beach, moreY = 0.12 * beach;
    const radius = island.radius + rim + 0.30 * beach;
    const qx = Math.abs(lx - moreX) - (island.pw + rim + moreX) + radius;
    const qy = Math.abs(ly - moreY) - (island.ph + rim + moreY) + radius;
    let d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
    if (beach > 0) {
      const ux = lx / island.pw, uy = ly / island.ph;
      const t = clamp(((0.8 * ux + 0.6 * uy) / (Math.hypot(ux, uy) || 1) - 0.35) / 0.65, 0, 1);
      const swell = t * t * (3 - 2 * t);
      d -= 1.05 * beach * swell * swell;
    }
    return d;
  }

  // Distance from a point in the pond to the island, in px. `away`, if given, receives the
  // direction pointing off the island.
  function islandDistance(x, y, away) {
    if (!island || !island.pw) return Infinity;
    const lx = x - island.x, ly = y - island.y;
    const d = islandOutline(lx, ly);
    if (away) {
      const ax = islandOutline(lx + 3, ly) - islandOutline(lx - 3, ly);
      const ay = islandOutline(lx, ly + 3) - islandOutline(lx, ly - 3);
      const n = Math.hypot(ax, ay) || 1;
      away.x = ax / n;
      away.y = ay / n;
    }
    return d;
  }

  function updateIsland(dt) {
    measureIsland(viewY);
    if (!island || !island.pw) return;
    // Now and then the water laps at a spot on the shore and sends out a small ring.
    island.nextLap -= dt;
    if (island.nextLap > 0) return;
    island.nextLap = 1.8 + 3.2 * Math.random();
    const reach = island.ph + island.rim + 1.3 * island.beach + 40;
    if (island.y + reach < viewY || island.y - reach > viewY + H) return;
    // Somewhere on the left or top shore, which have no beach to get in the way.
    const along = 0.9 * (2 * Math.random() - 1);
    if (Math.random() < 0.5) addRing(island.x - island.pw - island.rim - 5, island.y + along * island.ph, 0.010 + 0.009 * Math.random(), 5);
    else addRing(island.x + along * island.pw, island.y - island.ph - island.rim - 5, 0.010 + 0.009 * Math.random(), 5);
  }

  function setIsland(uniforms) {
    if (island && island.pw) {
      gl.uniform4f(uniforms.uIsland, island.x, island.y, island.pw, island.ph);
      gl.uniform4f(uniforms.uIslandLook, island.radius, island.rim, ISLAND_SEED, island.beach);
    } else {
      gl.uniform4f(uniforms.uIsland, 0, 0, 0, 0);
      gl.uniform4f(uniforms.uIslandLook, 0, 0, 0, 0);
    }
  }

  // Lily pads go in the side margins where there is room, alternating sides down the
  // pond. On narrow screens they hang off the edges instead. One that would land against
  // the island is moved down the pond, clear of it.
  function placePads() {
    randomState = pondSeed;
    pads = [];
    const margin = (W - Math.min(W, 960)) / 2;
    const roomy = margin > 130;
    const count = clamp(Math.round(P / 290), 3, MAX_PADS);
    for (let i = 0; i < count; i++) {
      const left = i % 2 === 0;
      const radius = roomy ? rand(32, 56) : rand(22, 36);
      const inset = roomy ? rand(radius + 18, Math.max(radius + 20, margin - radius * 0.5)) : radius * rand(-0.15, 0.3);
      const ax = left ? inset : W - inset;
      let ay = (i + rand(0.25, 0.75)) / count * P;
      if (islandDistance(ax, ay) < radius + 36) ay = island.y + island.ph + island.rim + 1.3 * island.beach + radius + rand(40, 80);
      pads.push({
        ax: ax, ay: ay,
        x: 0, y: 0, radius: radius, turn: rand(0, TAU), rot: 0, seed: rand(0, TAU)
      });
    }
  }

  function updatePads() {
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      pad.x = pad.ax + 2.6 * Math.sin(time * 0.31 + pad.seed);
      pad.y = pad.ay + 2.1 * Math.cos(time * 0.27 + pad.seed * 1.7);
      pad.rot = pad.turn + 0.06 * Math.sin(time * 0.19 + pad.seed * 2.3);
    }
  }

  // `delay` holds a ring back, so a splash can send out one set of circles after another.
  function addRing(x, y, strength, radius, delay) {
    if (rings.length < 16) rings.push({ x: x, y: y, age: -(delay || 0), strength: strength, radius: radius || 6 });
  }

  function eat(pellet, f) {
    pellet.eaten = true;
    addRing(pellet.x, pellet.y, 0.035, 6);
    f.burst = 0;
  }

  const away = { x: 0, y: 0 };

  function updateFish(f, dt) {
    // Wander: a slowly changing urge to turn left or right.
    f.wander += dt * 0.33;
    let turn = (noise(f.wander + f.seed) - 0.5) * 1.5;
    let cruise = f.length * (0.20 + 0.28 * noise(f.wander * 0.37 + f.seed * 3.1));

    // Turn back toward the pond when close to its edge.
    const margin = f.length * 1.1;
    let pullX = 0, pullY = 0;
    if (f.x < margin) pullX = 1 - f.x / margin; else if (f.x > W - margin) pullX = (W - f.x) / margin - 1;
    if (f.y < margin) pullY = 1 - f.y / margin; else if (f.y > P - margin) pullY = (P - f.y) / margin - 1;
    // Stay near the part of the pond that is on screen.
    const top = viewY - 0.15 * H, bottom = viewY + 1.15 * H;
    if (f.y < top - H || f.y > bottom + H) rejoin(f);
    else if (f.y < top) pullY += Math.min((top - f.y) / 160, 1.5);
    else if (f.y > bottom) pullY -= Math.min((f.y - bottom) / 160, 1.5);
    if (f.hurry > 0) {
      cruise += 50 * f.hurry;
      f.hurry = Math.max(0, f.hurry - dt / 4);
    }
    // Steer clear of the island: the closer to its shore, the harder the turn away.
    const reach = f.length * 0.8 + 24;
    const offshore = islandDistance(f.x, f.y, away);
    if (offshore < reach) {
      const push = 1.7 * (1 - offshore / reach);
      pullX += away.x * push;
      pullY += away.y * push;
    }
    const pull = Math.hypot(pullX, pullY);
    if (pull > 0) {
      turn += clamp(wrapAngle(Math.atan2(pullY, pullX) - f.heading), -1, 1) * 2.2 * Math.min(pull, 1.5);
    }

    // Keep a little distance from the others.
    for (let i = 0; i < fish.length; i++) {
      const other = fish[i];
      if (other === f) continue;
      const dx = f.x - other.x, dy = f.y - other.y, d = Math.hypot(dx, dy);
      if (d < 70 && d > 0.01) {
        turn += clamp(wrapAngle(Math.atan2(dy, dx) - f.heading), -1, 1) * 1.2 * (1 - d / 70);
      }
    }

    // Food comes first: head for the nearest pellet within reach.
    let target = null, nearest = 480;
    for (let i = 0; i < pellets.length; i++) {
      const pellet = pellets[i];
      if (pellet.eaten || pellet.age < 0.25) continue;
      const d = Math.hypot(pellet.x - f.x, pellet.y - f.y);
      if (d < nearest) { nearest = d; target = pellet; }
    }
    if (target) {
      turn = clamp(wrapAngle(Math.atan2(target.y - f.y, target.x - f.x) - f.heading) * 3.2, -2.8, 2.8);
      cruise = Math.min(110, 34 + nearest * 0.3);
      if (nearest < 9) eat(target, f);
    }

    // A fast pointer nearby startles a fish into a short dash away from it.
    if (f.burst > 0) {
      f.burst = Math.max(0, f.burst - dt / 0.9);
      turn = clamp(wrapAngle(f.flee - f.heading) * 6, -6, 6) * f.burst + turn * (1 - f.burst);
      cruise += 170 * f.burst;
    }

    f.turn += (turn - f.turn) * (1 - Math.exp(-dt / 0.3));
    f.heading += f.turn * dt;
    f.speed += (cruise - f.speed) * (1 - Math.exp(-dt / (cruise > f.speed ? 0.35 : 1.1)));
    f.x += Math.cos(f.heading) * f.speed * dt;
    f.y += Math.sin(f.heading) * f.speed * dt;

    // Tail beat: faster and wider the harder the fish is swimming.
    f.gait = clamp(0.35 + f.speed / (f.length * 0.55), 0.35, 1.5);
    f.phase += dt * TAU * (0.7 + 1.5 * f.speed / (f.length * 0.45));

    // The spine is a chain dragged behind the head. Each joint may only bend so far
    // against the one before it: stiff near the head, loose toward the tail.
    const seg = f.length / (JOINTS - 1);
    f.jx[0] = f.x;
    f.jy[0] = f.y;
    let previous = f.heading + Math.PI;
    for (let i = 1; i < JOINTS; i++) {
      const limit = 0.03 + 0.17 * i / (JOINTS - 1);
      const wanted = Math.atan2(f.jy[i] - f.jy[i - 1], f.jx[i] - f.jx[i - 1]);
      const angle = previous + clamp(wrapAngle(wanted - previous), -limit, limit);
      f.jx[i] = f.jx[i - 1] + Math.cos(angle) * seg;
      f.jy[i] = f.jy[i - 1] + Math.sin(angle) * seg;
      previous = angle;
    }
  }

  // Lays the swimming wave over the spine and writes the fish's triangles into the mesh.
  function buildFish(f, offset) {
    const last = JOINTS - 1;
    for (let i = 0; i < JOINTS; i++) {
      const s = i / last;
      const a = Math.max(i - 1, 0), b = Math.min(i + 1, last);
      const tx = f.jx[a] - f.jx[b], ty = f.jy[a] - f.jy[b], len = Math.hypot(tx, ty) || 1;
      const sway = f.length * (0.004 + 0.062 * Math.pow(s, 2.2)) * f.gait * Math.sin(f.phase - s * 5.6);
      f.rx[i] = f.jx[i] - ty / len * sway;
      f.ry[i] = f.jy[i] + tx / len * sway;
    }

    let o = offset * 4;
    const half = RIBBON * f.length;
    for (let i = 0; i < JOINTS; i++) {
      const a = Math.max(i - 1, 0), b = Math.min(i + 1, last);
      const tx = f.rx[a] - f.rx[b], ty = f.ry[a] - f.ry[b], len = Math.hypot(tx, ty) || 1;
      const nx = -ty / len * half, ny = tx / len * half;
      mesh[o++] = f.rx[i] + nx; mesh[o++] = f.ry[i] + ny; mesh[o++] = i / last; mesh[o++] = 1;
      mesh[o++] = f.rx[i] - nx; mesh[o++] = f.ry[i] - ny; mesh[o++] = i / last; mesh[o++] = -1;
    }

    for (let k = 0; k < FINS.length; k++) {
      const fin = FINS[k];
      const i = Math.round(fin.at * last);
      const a = Math.max(i - 1, 0), b = Math.min(i + 1, last);
      const tx = f.rx[a] - f.rx[b], ty = f.ry[a] - f.ry[b], len = Math.hypot(tx, ty) || 1;
      const hx = tx / len, hy = ty / len;        // toward the head
      for (let side = -1; side <= 1; side += 2) {
        const nx = -hy * side, ny = hx * side;   // out from the body on this side
        const angle = fin.angle + 0.16 * Math.sin(f.phase * 0.5 + side) + 0.25 * clamp(f.turn * side, 0, 1);
        const ax = -hx * Math.cos(angle) + nx * Math.sin(angle);
        const ay = -hy * Math.cos(angle) + ny * Math.sin(angle);
        const rootX = f.rx[i] + nx * half * fin.body, rootY = f.ry[i] + ny * half * fin.body;
        const tipX = rootX + ax * fin.length * f.length, tipY = rootY + ay * fin.length * f.length;
        const wx = -ay * fin.width * f.length, wy = ax * fin.width * f.length;
        const quad = [
          rootX + wx, rootY + wy, 0, 1, rootX - wx, rootY - wy, 0, -1, tipX + wx, tipY + wy, 1, 1,
          tipX + wx, tipY + wy, 1, 1, rootX - wx, rootY - wy, 0, -1, tipX - wx, tipY - wy, 1, -1
        ];
        for (let q = 0; q < quad.length; q++) mesh[o++] = quad[q];
      }
    }
  }

  // ── Pictures in the water ──────────────────────────────────────────────────
  // Each paper or project picture is drawn into the underwater scene at the spot its <img>
  // occupies on the page, so ripples bend it and fish pass over it. The <img> stays in the
  // page for layout, for screen readers and as the fallback.
  // It is hidden (class "in-pond") from the moment the pond takes a picture on, before the
  // picture has even loaded, so a picture is only ever seen under the water. The page holds
  // its pictures back until then (class "pond-loading", set in the page's head).

  let tiles = [];
  let dim = 0, dimWanted = 0;        // pictures darken while a detail sheet is open

  function uploadTile(tile) {
    const source = tile.source;
    const scale = Math.min(1, 2048 / Math.max(source.naturalWidth, source.naturalHeight));
    let pixels = source;
    if (scale < 1) {
      pixels = document.createElement('canvas');
      pixels.width = Math.round(source.naturalWidth * scale);
      pixels.height = Math.round(source.naturalHeight * scale);
      pixels.getContext('2d').drawImage(source, 0, 0, pixels.width, pixels.height);
    }
    tile.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tile.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    tile.aspect = source.naturalWidth / source.naturalHeight;
    tile.frame.classList.add('in-pond');
  }

  function findTiles() {
    const frames = document.querySelectorAll('.page .paper-tile-image');
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const img = frame.querySelector('img');
      if (!img) continue;
      const tile = {
        frame: frame, source: new Image(), texture: null, aspect: 1, box: null, radius: 0,
        show: 0, hover: false, lift: 0, pan: 0
      };
      tiles.push(tile);
      frame.classList.add('in-pond');
      const giveBack = function () {
        tile.texture = null;
        frame.classList.remove('in-pond');
      };
      tile.source.onload = function () {
        if (lost) return;
        try { uploadTile(tile); } catch (error) { giveBack(); }
      };
      tile.source.onerror = giveBack;
      tile.source.src = img.currentSrc || img.src;
      const card = frame.closest('.paper-tile') || frame;
      card.addEventListener('pointerenter', function (event) { if (event.pointerType === 'mouse') tile.hover = true; });
      card.addEventListener('pointerleave', function () { tile.hover = false; });
    }
    measureTiles();
  }

  // A picture keeps the rounded corners its frame has on the page; narrow layouts round less.
  function measureTiles() {
    for (let i = 0; i < tiles.length; i++) {
      tiles[i].radius = parseFloat(getComputedStyle(tiles[i].frame).borderTopLeftRadius) || 0;
    }
  }

  function updateTiles(dt) {
    dim += (dimWanted - dim) * (1 - Math.exp(-dt / 0.3));
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const box = tile.frame.getBoundingClientRect();
      tile.box = box.bottom > -40 && box.top < H + 40 && box.width > 0 ? box : null;
      tile.lift += ((tile.hover ? 1 : 0) - tile.lift) * (1 - Math.exp(-dt / 0.22));
      if (tile.texture) tile.show = Math.min(1, tile.show + dt / 0.5);

      // A picture wider than its frame can be scrolled sideways: scripts/animations.js slides
      // it on hover and visitors can swipe it. Show the same part of the image in the water.
      const range = tile.frame.scrollWidth - tile.frame.clientWidth;
      tile.pan = range > 1 ? clamp(tile.frame.scrollLeft / range, 0, 1) : 0;
    }
  }

  function drawTiles() {
    const u = tileProgram.uniforms;
    gl.useProgram(tileProgram.program);
    gl.uniform2f(u.uRes, W, H);
    gl.uniform3fv(u.uFog, FOG);
    gl.uniform1i(u.uImage, 0);
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        if (!tile.texture || !tile.box) continue;
        // Hovering lifts a picture toward the surface: a touch larger, clearer, shadow further off.
        const grow = 1 + 0.02 * tile.lift;
        const w = tile.box.width * grow, h = tile.box.height * grow;
        const x = tile.box.left - (w - tile.box.width) / 2, y = tile.box.top - (h - tile.box.height) / 2;
        const drop = pass === 0 ? 5 + 7 * tile.lift : 0;
        gl.uniform4f(u.uTile, x + drop * 0.7, y + drop, w, h);
        gl.uniform4f(u.uQuad, x - 30, y - 30, w + 60, h + 60);
        gl.uniform4f(u.uLook, tile.radius, 0.17 - 0.12 * tile.lift, 0.5 * dim, pass === 0 ? 1 : 0);
        gl.uniform1f(u.uShow, tile.show * tile.show * (3 - 2 * tile.show));
        if (pass === 1) {
          const frameAspect = w / h;
          if (tile.aspect > frameAspect) {
            const span = frameAspect / tile.aspect;
            gl.uniform4f(u.uCrop, tile.pan * (1 - span), span, 0, 1);
          } else {
            const span = tile.aspect / frameAspect;
            gl.uniform4f(u.uCrop, 0, 1, (1 - span) / 2, span);
          }
          bindTexture(0, tile.texture);
        }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    }
  }

  // ── Disturbing the water ───────────────────────────────────────────────────

  const splats = new Float32Array(MAX_SPLATS * 4);
  let splatCount = 0;

  function pushSplat(x, y, radius, push) {
    if (splatCount >= MAX_SPLATS) return;
    splats[splatCount * 4] = x;
    splats[splatCount * 4 + 1] = y;
    splats[splatCount * 4 + 2] = radius;
    splats[splatCount * 4 + 3] = push;
    splatCount++;
  }

  function gatherSplats(step) {
    splatCount = 0;
    // A swimming fish pushes water up at its nose and lets it drop behind, which leaves a
    // faint wake. Every few seconds it also touches the surface and sets off a ring.
    for (let i = 0; i < fish.length; i++) {
      const f = fish[i];
      const shallow = 1 - 0.7 * f.depth;
      const bow = 0.0035 * shallow * f.speed / 30;
      pushSplat(f.x, f.y, f.length * 0.06 + 2, bow);
      pushSplat(f.rx[4], f.ry[4], f.length * 0.06 + 2, -bow);
      f.nextRing -= step;
      if (f.nextRing <= 0) {
        f.nextRing = (2.2 + 4.5 * Math.random()) / (0.55 + shallow);
        addRing(f.x, f.y, 0.022 * shallow * (0.7 + 0.6 * Math.random()), 7);
      }
    }
    // A ring is a short, fading burst of quick pushes, which spreads as a few fine circles.
    for (let i = rings.length - 1; i >= 0; i--) {
      const ring = rings[i];
      ring.age += step;
      if (ring.age < 0) continue;
      const fade = 1 - ring.age / 0.4;
      if (fade <= 0) { rings.splice(i, 1); continue; }
      pushSplat(ring.x, ring.y, ring.radius, -ring.strength * fade * fade * Math.cos(ring.age * TAU * 10.0));
    }
    while (pointerSplats.length && splatCount < MAX_SPLATS) {
      const s = pointerSplats.shift();
      pushSplat(s.x, s.y, 6, s.push);
    }
  }

  function stepSimulation() {
    gatherSplats(1 / SIM_HZ);
    drawInto(simWrite);
    gl.disable(gl.BLEND);
    gl.useProgram(simProgram.program);
    bindTexture(0, simRead.texture);
    gl.uniform1i(simProgram.uniforms.uPrev, 0);
    gl.uniform2f(simProgram.uniforms.uTexel, 1 / simRead.width, 1 / simRead.height);
    gl.uniform2f(simProgram.uniforms.uPondSize, W, P);
    gl.uniform4fv(simProgram.uniforms.uSplat, splats);
    gl.uniform1i(simProgram.uniforms.uSplatCount, splatCount);
    gl.uniform4fv(simProgram.uniforms.uPad, padData);
    gl.uniform1i(simProgram.uniforms.uPadCount, pads.length);
    setIsland(simProgram.uniforms);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const swap = simRead;
    simRead = simWrite;
    simWrite = swap;
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  const padData = new Float32Array(MAX_PADS * 4);
  const pelletData = new Float32Array(MAX_PELLETS * 4);
  let shown = false;

  function drawFloor() {
    drawInto(floor);
    gl.disable(gl.BLEND);
    gl.useProgram(floorProgram.program);
    gl.uniform2f(floorProgram.uniforms.uPondSize, W, P);
    gl.uniform1f(floorProgram.uniforms.uSeed, (pondSeed % 1000) / 10);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function drawFishPart(f, kind, first, count, shadow) {
    const u = fishProgram.uniforms;
    const lift = 1 - f.depth;                      // height above the pond floor
    gl.uniform1i(u.uKind, kind);
    gl.uniform1f(u.uShadow, shadow ? 1 : 0);
    gl.uniform2f(u.uOffset, shadow ? 4 + 9 * lift : 0, shadow ? 6 + 13 * lift : 0);
    gl.drawArrays(kind === 0 ? gl.TRIANGLE_STRIP : gl.TRIANGLES, first, count);
  }

  function draw() {
    updatePads();
    for (let i = 0; i < pads.length; i++) {
      padData[i * 4] = pads[i].x;
      padData[i * 4 + 1] = pads[i].y;
      padData[i * 4 + 2] = pads[i].radius;
      padData[i * 4 + 3] = pads[i].rot;
    }

    // 1. Underwater picture: floor, pad shadows, pictures, then fish shadows and fish.
    drawInto(scene);
    gl.disable(gl.BLEND);
    gl.useProgram(baseProgram.program);
    bindTexture(0, floor.texture);
    gl.uniform1i(baseProgram.uniforms.uFloor, 0);
    gl.uniform2f(baseProgram.uniforms.uRes, W, H);
    gl.uniform2f(baseProgram.uniforms.uPondSize, W, P);
    gl.uniform2f(baseProgram.uniforms.uView, 0, viewY);
    gl.uniform4fv(baseProgram.uniforms.uPad, padData);
    gl.uniform1i(baseProgram.uniforms.uPadCount, pads.length);
    setIsland(baseProgram.uniforms);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (tiles.length) drawTiles();

    for (let i = 0; i < fish.length; i++) buildFish(fish[i], i * FISH_VERTS);
    gl.useProgram(fishProgram.program);
    gl.bindVertexArray(fishVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, fishBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.DYNAMIC_DRAW);
    gl.uniform2f(fishProgram.uniforms.uRes, W, H);
    gl.uniform2f(fishProgram.uniforms.uView, 0, viewY);
    gl.uniform3fv(fishProgram.uniforms.uFog, FOG);
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < fish.length; i++) {
        const f = fish[i];
        if (f.y - viewY < -f.length * 1.5 || f.y - viewY > H + f.length * 1.5) continue;
        const u = fishProgram.uniforms;
        gl.uniform3fv(u.uBase, f.look.base);
        gl.uniform3fv(u.uPatch, f.look.patch);
        gl.uniform3fv(u.uFin, f.look.fin);
        gl.uniform4f(u.uLook, f.seed, f.look.cut, 0.08 + 0.34 * f.depth, 1);
        const first = i * FISH_VERTS;
        drawFishPart(f, 1, first + JOINTS * 2, 24, pass === 0);
        drawFishPart(f, 0, first, JOINTS * 2, pass === 0);
      }
    }
    gl.bindVertexArray(null);

    // 2. Through the surface, onto the page.
    let n = 0;
    for (let i = 0; i < pellets.length && n < MAX_PELLETS; i++) {
      const pellet = pellets[i];
      pelletData[n * 4] = pellet.x;
      pelletData[n * 4 + 1] = pellet.y;
      pelletData[n * 4 + 2] = 2.6 * clamp(pellet.age / 0.25, 0, 1);
      pelletData[n * 4 + 3] = pellet.eaten ? clamp(1 - pellet.gone / 0.3, 0, 1) : clamp(1 - (pellet.age - 22) / 3, 0, 1);
      n++;
    }
    drawInto(null);
    gl.disable(gl.BLEND);
    const u = compositeProgram.uniforms;
    gl.useProgram(compositeProgram.program);
    bindTexture(0, scene.texture);
    bindTexture(1, simRead.texture);
    gl.uniform1i(u.uScene, 0);
    gl.uniform1i(u.uWater, 1);
    gl.uniform2f(u.uRes, W, H);
    gl.uniform2f(u.uPondSize, W, P);
    gl.uniform2f(u.uSimSize, simRead.width, simRead.height);
    gl.uniform2f(u.uView, 0, viewY);
    gl.uniform1f(u.uTime, time);
    gl.uniform1f(u.uPx, dpr);
    gl.uniform1f(u.uCell, cell);
    gl.uniform4fv(u.uPad, padData);
    gl.uniform1i(u.uPadCount, pads.length);
    gl.uniform4fv(u.uPellet, pelletData);
    gl.uniform1i(u.uPelletCount, n);
    setIsland(u);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (!shown) {
      shown = true;
      document.documentElement.classList.add('has-pond');
    }
  }

  // ── Sizing ─────────────────────────────────────────────────────────────────

  let densityCap = 2;   // lowered if frames run long

  function resize() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const scrollable = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    let pondHeight = Math.round(height + scrollable * SCROLL);
    // Phones change the viewport height as their toolbars slide away; ignore small changes.
    if (width === W && Math.abs(pondHeight - P) < 90) pondHeight = P;
    const density = Math.min(window.devicePixelRatio || 1, densityCap);
    if (width === W && height === H && pondHeight === P && density === dpr && scene) return;

    const pondChanged = width !== W || pondHeight !== P || !simRead;
    W = width;
    H = height;
    P = pondHeight;
    dpr = density;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);

    freeTarget(scene);
    scene = makeTarget(canvas.width, canvas.height, gl.RGBA8, gl.UNSIGNED_BYTE);
    if (pondChanged) {
      freeTarget(simRead);
      freeTarget(simWrite);
      freeTarget(floor);
      // Two px per cell, coarser on very long pages so the simulation stays cheap.
      cell = Math.max(2, Math.ceil(Math.sqrt(W * P / 800000)));
      const simW = Math.ceil(W / cell), simH = Math.ceil(P / cell);
      simRead = makeTarget(simW, simH, gl.RGBA16F, gl.HALF_FLOAT);
      simWrite = makeTarget(simW, simH, gl.RGBA16F, gl.HALF_FLOAT);
      // The floor is soft, so half resolution is plenty; very tall ponds get less.
      const floorScale = Math.min(0.5 * Math.min(dpr, 2), 2048 / W, 4096 / P);
      floor = makeTarget(Math.ceil(W * floorScale), Math.ceil(P * floorScale), gl.RGBA8, gl.UNSIGNED_BYTE);
      drawFloor();
      measureIslandCorners();
      measureIsland(currentView());
      placePads();
      populate();
    }
    if (reducedMotion) drawStill();
  }

  function currentView() {
    return clamp(window.scrollY * SCROLL, 0, Math.max(0, P - H));
  }

  // With motion turned off: one still picture of the pond, no simulation.
  function drawStill() {
    viewY = currentView();
    for (let i = 0; i < fish.length; i++) updateFish(fish[i], 1 / 30);
    draw();
  }

  // ── Loop ───────────────────────────────────────────────────────────────────

  let running = false, lost = false, frameId = 0, lastFrame = 0, simDebt = 0;
  let slowFrames = 0, sampledFrames = 0;

  function frame(now) {
    // The first timestamp after a start can predate start() itself, so never step backwards.
    const elapsed = Math.max(0, (now - lastFrame) / 1000);
    lastFrame = now;
    const dt = Math.min(elapsed, 0.05);
    time += dt;
    viewY = currentView();

    updateIsland(dt);
    for (let i = 0; i < fish.length; i++) updateFish(fish[i], dt);
    updateTiles(dt);
    for (let i = pellets.length - 1; i >= 0; i--) {
      const pellet = pellets[i];
      pellet.age += dt;
      if (pellet.eaten) pellet.gone += dt;
      if (pellet.gone > 0.3 || pellet.age > 25) pellets.splice(i, 1);
    }

    simDebt = Math.min(simDebt + dt * SIM_HZ, 4);
    while (simDebt >= 1) {
      stepSimulation();
      simDebt -= 1;
    }
    draw();

    // Halve the extra pixel density if most of a two-second stretch ran under ~45fps.
    sampledFrames++;
    if (elapsed > 0.022) slowFrames++;
    if (sampledFrames >= 120) {
      if (slowFrames > 80 && densityCap > 1) {
        densityCap = Math.max(1, densityCap - 0.5);
        resize();
      }
      sampledFrames = 0;
      slowFrames = 0;
    }
    if (running) frameId = requestAnimationFrame(frame);
  }

  function start() {
    if (running || reducedMotion || lost || document.hidden) return;
    running = true;
    lastFrame = performance.now();
    sampledFrames = 0;
    slowFrames = 0;
    frameId = requestAnimationFrame(frame);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(frameId);
  }

  // ── Input ──────────────────────────────────────────────────────────────────

  let lastPointer = null;

  function onPointerMove(event) {
    const x = event.clientX, y = event.clientY + viewY, now = performance.now();
    if (lastPointer && now - lastPointer.t < 120) {
      const dx = x - lastPointer.x, dy = y - lastPointer.y;
      const dist = Math.hypot(dx, dy);
      const speed = dist / Math.max((now - lastPointer.t) / 1000, 0.004);
      // Trail a few small pushes along the path, stronger the faster the pointer moves.
      const steps = clamp(Math.round(dist / 9), 1, 4);
      const push = -0.03 * clamp(speed / 900, 0.12, 1) / steps;
      for (let i = 1; i <= steps && pointerSplats.length < 12; i++) {
        pointerSplats.push({ x: lastPointer.x + dx * i / steps, y: lastPointer.y + dy * i / steps, push: push });
      }
      if (speed > 800) {
        for (let i = 0; i < fish.length; i++) {
          const f = fish[i];
          if (Math.hypot(f.x - x, f.y - y) < 130 && f.burst < 0.3) {
            f.burst = 1;
            f.flee = Math.atan2(f.y - y, f.x - x);
          }
        }
      }
    }
    lastPointer = { x: x, y: y, t: now };
  }

  function onPointerDown(event) {
    addRing(event.clientX, event.clientY + viewY, 0.05, 7);
  }

  // A click on open water drops a food pellet. Clicks on text, links, cards, images and the island are left alone.
  function onClick(event) {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('a, button, input, textarea, select, label, p, h1, h2, h3, img, dialog, .paper-tile, .site-footer')) return;
    if (islandDistance(event.clientX, event.clientY + viewY) < 8) return;
    if (pellets.length >= MAX_PELLETS) return;
    pellets.push({ x: event.clientX, y: event.clientY + viewY, age: 0, eaten: false, gone: 0 });
  }

  // ── Start-up ───────────────────────────────────────────────────────────────

  // With motion turned off the pond is a still picture that does not follow the page, so
  // there is no island then and the photo keeps its ordinary look.
  if (!reducedMotion) findIsland();

  try {
    setupGl();
    resize();
  } catch (error) {
    console.warn('pond:', error);
    return;
  }
  if (!scene) return;

  window.addEventListener('resize', resize);
  window.addEventListener('load', resize);
  if (window.ResizeObserver) new ResizeObserver(resize).observe(document.body);

  canvas.addEventListener('webglcontextlost', function (event) {
    event.preventDefault();
    lost = true;
    stop();
    // The pictures in the water are gone with the context, so show the page's own again.
    for (let i = 0; i < tiles.length; i++) {
      tiles[i].texture = null;
      tiles[i].frame.classList.remove('in-pond');
    }
    if (island) island.frame.classList.remove('on-island');
  });
  canvas.addEventListener('webglcontextrestored', function () {
    lost = false;
    try { setupGl(); W = 0; resize(); } catch (error) { return; }
    for (let i = 0; i < tiles.length; i++) {
      if (tiles[i].source.complete && tiles[i].source.naturalWidth) uploadTile(tiles[i]);
    }
    if (island) island.frame.classList.add('on-island');
    start();
  });

  if (reducedMotion) return;

  findTiles();
  // The photo is on the island from here on, so the page gives it a slighter shadow.
  if (island) island.frame.classList.add('on-island');
  window.addEventListener('resize', function () {
    measureTiles();
    measureIslandCorners();
  });
  // The detail sheet (scripts/paper-sheet.js) says when it opens and closes: splash as it
  // opens, and keep the pictures dimmed while it is up.
  window.addEventListener('pond:splash', function (event) {
    const x = event.detail.x, y = event.detail.y + viewY;
    addRing(x, y, 0.16, 16);
    addRing(x, y, 0.11, 12, 0.22);
    addRing(x, y, 0.07, 10, 0.46);
  });
  window.addEventListener('pond:dim', function (event) { dimWanted = event.detail.on ? 1 : 0; });

  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerdown', onPointerDown, { passive: true });
  window.addEventListener('click', onClick);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stop(); else start();
  });
  start();
})();
