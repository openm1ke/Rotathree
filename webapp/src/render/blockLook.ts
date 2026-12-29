// Shared WebGL tile appearance for both boards and previews.
import type { BlockSkin, BlockTones } from './theme';

/** Half the side of a block in a cell one unit wide: blocks nearly touch, a
 * thin dark line between them, as close as Cube's. */
export const BLOCK_HALF = 0.485;
export const LANDING_OPACITY = 0.6;

type Rgb = [number, number, number];

const rgbOf = (hex: string): Rgb => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** How bright a colour looks, 0 to 1, as WCAG reckons it. */
export function luminance(hex: string): number {
  const linear = (c: number): number => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = rgbOf(hex);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The colour of a pip on a block of `tones`: white, or dark on a block too
 * light for white to show. */
export const markColour = (tones: BlockTones): string =>
  luminance(tones.base) > 0.72 ? '#2a2633' : 'rgba(255, 255, 255, 0.97)';

/** Where the pips of one to nine are, as on dice, then as a three-by-three. */
const PIPS: readonly (readonly [number, number])[][] = [
  [[0, 0]],
  [[-1, -1], [1, 1]],
  [[-1, -1], [0, 0], [1, 1]],
  [[-1, -1], [1, -1], [-1, 1], [1, 1]],
  [[-1, -1], [1, -1], [0, 0], [-1, 1], [1, 1]],
  [[-1, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [1, 1]],
  [[-1, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [1, 1]],
  [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]],
  [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]],
];

/** The pips on a block of colour `slot` in `skin`, as centres and a radius
 * in face coordinates (-0.5 to 0.5, y down): as many as the slot's number on
 * dice, none on the others. */
export function pipsOf(skin: BlockSkin, slot: number): { x: number; y: number; r: number }[] {
  if (skin !== 'colourDice') return [];
  const layout = PIPS[slot % PIPS.length];
  const r = layout.length > 6 ? 0.062 : layout.length === 1 ? 0.1 : 0.072;
  return layout.map(([x, y]) => ({ x: x * 0.2, y: y * 0.2, r }));
}

// Both renderers use the same face coordinates and sRGB palette. A positive
// style is a tile, leaving zero for the field's untextured shapes.
export const styles: Record<BlockSkin, number> = {
  classic: 1, retro: 2, colourDice: 3, soft: 4, candy: 5, gem: 6,
};

// Encode the actual pip layouts as 3x3 bitmaps for the shader.
const masks = PIPS.map(layout => layout.reduce((bits, [x, y]) => bits | (1 << (4 + 3 * y + x)), 0));

export const blockGLSL = /* glsl */ `
  float boxDistance(vec2 p, vec2 h, float r) {
    vec2 d = abs(p) - h + r;
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
  }
  float cover(float d, float aa) {
    return clamp(0.5 - d / aa, 0.0, 1.0);
  }
  // One signed distance for the face and active halo.
  float blockDistance(vec2 p, int style) {
    if (style == ${styles.gem}) {
      vec2 a = abs(p);
      return max(max(a.x,a.y)-.48, (a.x+a.y-.77)*.7071);
    }
    float r = style == ${styles.soft} ? .1152 : style == ${styles.retro} ? 0. :
      style == ${styles.colourDice} || style == ${styles.candy} ? .21 : .17;
    return boxDistance(p, vec2(style == ${styles.soft} ? .48 : ${BLOCK_HALF}), r);
  }
  vec4 blockFace(vec2 p, vec3 base, int style, int slot, float darkInk, float aa) {
    const vec3 white = vec3(1.);
    float d = blockDistance(p,style);
    vec3 col = base;
    if (style == ${styles.gem}) {
      // An octagon with a smaller, offset table. Each bevel splits in two.
      vec2 q = p + vec2(0., .035);
      vec2 b = abs(q);
      float edge = max(max(b.x,b.y)-.31, (b.x+b.y-.50)*.7071);
      bool corner = min(b.x,b.y) > max(b.x,b.y)*.60;
      float shade = corner ? -sign(q.x)*.22-sign(q.y)*.43 :
        b.y>b.x ? -sign(q.y)*.57 : -sign(q.x)*.32;
      float across = b.y>b.x ? q.x*sign(q.y) : -q.y*sign(q.x);
      shade += step(edge*2.7-.18, across)*.23-.12;
      vec3 facet = shade>0. ? mix(base,white,shade) : base*(1.+shade);
      vec3 table = mix(base,white,.28*max(0.,-q.y*3.)+.20*cover(q.y+.55*q.x+.07,aa));
      col = mix(table,facet,cover(-edge,aa));
    } else if (style == ${styles.retro}) {
      vec2 a = abs(p);
      if (max(a.x,a.y) > .36) {
        float shade = a.x>a.y ? (p.x<0. ? .21 : -.18) : (p.y<0. ? .62 : -.35);
        col = shade>0. ? mix(base,white,shade) : base*(1.+shade);
      }
      if (max(a.x,a.y)>.47) col=base*.36;
      if (p.x>-.34 && p.y>-.34 && ((p.x<-.265 && p.y<-.265) || (p.x<-.145 && p.y<-.305)))
        col=mix(col,white,.8);
    } else if (style == ${styles.candy}) {
      float edge = smoothstep(-.075,0.,d);
      col = base*(.99-.29*exp(-26.*p.y*p.y)-edge*.46);
      float glow = max(0.,1.-length(p-vec2(0.,.39)) * 2.1);
      col = mix(col,white,.76*glow*glow);
      float cap = cover(max(d+.053,p.y+.08+.20*p.x+.32*p.x*p.x),aa);
      col = mix(col,white,cap*clamp(.14-1.22*p.y,0.,.78));
      col = mix(col,white,edge*max(0.,-p.y*1.6));
      float glint = min(boxDistance(p+vec2(.145,.378),vec2(.16,.024),.023),length(p-vec2(.078,-.378))-.023);
      col = mix(col,white,.94*cover(glint,aa));
    } else if (style != ${styles.soft}) {
      float slope = p.x+p.y;
      float light = .16*max(0.,1.-length(p+vec2(.1,.14))*2.)-.18*slope;
      light -= smoothstep(-.1,0.,d)*(.18+.45*slope);
      col = light>0. ? mix(base,white,light) : base*(1.+light);
      vec2 h = (p+vec2(.03,.20))*vec2(4.,10.);
      vec2 spark = (p+vec2(.22))*23.;
      col = mix(col,white,min(1.,.43*exp(-dot(h,h))+.72*exp(-dot(spark,spark))));
      if (style == ${styles.colourDice}) {
        const int masks[9] = int[9](${masks.join(',')});
        vec2 cell = clamp(floor(p*5.+.5),-1.,1.);
        int bit = int(4.+cell.x+3.*cell.y);
        if ((masks[slot] & (1 << bit)) != 0) {
          float radius = slot==0 ? .1 : slot>5 ? .062 : .072;
          vec2 offset = p-cell*.2;
          col *= 1.-.35*cover(length(offset-vec2(0.,.016))-radius,aa);
          col = mix(col,mix(white,vec3(.165,.149,.2),darkInk),cover(length(offset)-radius,aa));
        }
      }
    }
    return vec4(col,cover(d,aa));
  }
`;
