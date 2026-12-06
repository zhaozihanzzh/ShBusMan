import { invoke, Channel } from "@tauri-apps/api/core";

let pathInputEl: HTMLInputElement | null;

pathInputEl = document.querySelector("#path-input");
window.addEventListener("DOMContentLoaded", () => {
  document.querySelector("#load-all-form")?.addEventListener("submit", (e) => {
    if (pathInputEl) {
      e.preventDefault();
      load_all();
    } else {
      console.log("Can't find element");
    }
  })
});

async function load_all() {
  if (!pathInputEl) return;
  await invoke("load_bus_routes", {
    path: pathInputEl.value,
    onEvent,
  });
}

type Coordinate = {
  lat: number;
  lon: number;
};

type BusRouteEvent =
  | {
      event: "add";
      data: {
        name: string;
        path: Coordinate[];
      };
    }
  | {
      event: "addFinished";
      data: {};
    };

let map: any;
const script = document.createElement("script");
script.type = "text/javascript";
script.src = `https://api.map.baidu.com/getscript?v=3.0&ak=${API_KEY}`;
document.body.appendChild(script);

// Distinct colors are cycled per route, so overlapping routes can be told
// apart statically. After the palette wraps, routes alternate between solid
// and dashed strokes for an extra distinguishing factor.
const ROUTE_COLORS = [
  "#d63031", // red
  "#0984da", // blue
  "#00b945", // green
  "#e16c2b", // orange
  "#6c5fc7", // purple
  "#fdcb6e", // yellow
  "#e84393", // pink
  "#00cec9", // cyan
  "#636e72", // gray
  "#a29bfe", // lavender
];

// ── Route label manager ──────────────────────────────────────────
//
// Design: bus-route text labels with overlap avoidance
// -------------------------------------------------------
// Problem:  Each route needs a visible name label. When two or more routes
// share the same stretch of road, their labels will stack on top of each
// other and become illegible.
//
// Approach (pixel-space greedy placement):
//   1. Visibility filter   — skip routes entirely outside the viewport.
//   2. Candidate sampling  — for each visible route, pick up to 7 evenly-
//      spaced geographic points that are within the viewport. These become
//      candidate label anchor positions (converted to pixel coords via
//      BMap.Map.pointToOverlayPixel).
//   3. AABB collision test  — estimate each label's pixel bounding box
//      from the text length × char-width and the current font size. Track
//      an "occupied" list of already-placed rectangles.
//   4. Greedy assignment   — iterate plans in insertion order. For each
//      plan, try every candidate × every vertical offset (0, ±24, ±48 px).
//      Score = (overlapCount, abs(offsetY), distance-to-midPx).
//      Pick the combination with the fewest overlaps; ties broken by
//      smaller offset, then by proximity to the route's midpoint.
//   5. Fallback            — if every candidate overlaps at least one
//      existing label, the algorithm still picks the one with the least
//      overlap, so labels on parallel routes naturally spread out.
//
// Why not label collision from Baidu Maps API?
//   BMap.Label does not expose a pixel bounding-box after rendering, so
//   we estimate it ourselves. The estimate is conservative (slightly wider)
//   to avoid crowding.
// -------------------------------------------------------
//
// Adds text labels on polylines. Labels adapt to zoom level and
// only show when at least part of the route is in the current viewport.
class RouteLabelManager {
  private entries: Array<{
    name: string;
    polyline: any;
    halo: any;
    label: any;
    bdPoints: any[];
    baseColor: string;
    baseWeight: number;
    zIndex: number;
  }> = [];
  private map: any;
  private minZoomForLabel = 13;
  /** 当前悬停高亮的线路下标，null 表示没有 */
  private hoveredIndex: number | null = null;

  /** 当前点击聚焦的线路下标，null 表示未聚焦 */
  private focusedIndex: number | null = null;

  /** 点击（名牌）后抑制一次地图 click，避免立即退出聚焦 */
  private suppressNextMapClick = false;


  constructor(map: any) {
    this.map = map;
    map.addEventListener("dragend", () => this.updateAll());
    map.addEventListener("zoomend", () => this.updateAll());
    map.addEventListener("moveend", () => this.updateAll());
    // 点击地图空白处退出聚焦状态
    map.addEventListener("click", () => this.handleMapClick());
  }

  /** Add a named route -- draws polyline and its text label. */
  addRoute(name: string, points: Array<any>) {
    const index = this.entries.length;
    // 每条线轮换使用不同颜色；颜色用完一轮后改用虚线，进一步提高可区分度
    const color = ROUTE_COLORS[index % ROUTE_COLORS.length];
    const dashed = Math.floor(index / ROUTE_COLORS.length) % 2 === 1;
    const lineStyle = dashed ? "dashed" : "solid";
    const baseWeight = 5;

    // 白色“光晕”底边 + 彩色主线：重合路段也能看清每条线路的走向
    const halo = new BMap.Polyline(points, {
      strokeColor: "#ffffff",
      strokeWeight: baseWeight + 4,
      strokeOpacity: 0.9,
      strokeStyle: lineStyle,
    });
    this.map.addOverlay(halo);

    const polyline = new BMap.Polyline(points, {
      strokeColor: color,
      strokeWeight: baseWeight,
      strokeOpacity: 0.9,
      strokeStyle: lineStyle,
    });
    this.map.addOverlay(polyline);

    const midIdx = Math.floor(points.length / 2);
    const midPoint = points[midIdx];

    const label = new BMap.Label(name, {
      position: midPoint,
      offset: new BMap.Size(0, 0),
    });
    label.setStyle({
      color,
      fontSize: "13px",
      fontWeight: "bold",
      backgroundColor: "rgba(255,255,255,0.92)",
      border: `1px solid ${color}`,
      borderRadius: "3px",
      padding: "2px 6px",
      boxShadow: "0 1px 3px rgba(0,0,0,0.3)",
      cursor: "pointer",
    });
    // 鼠标移到线路名牌上时，把这条线路“凸”出来；移开时恢复
    label.addEventListener("mouseover", () => this.hoverRoute(index, true));
    label.addEventListener("mouseout", () => this.hoverRoute(index, false));
    // 点击名牌：进入/退出聚焦状态
    label.addEventListener("click", () => this.focusRoute(index));
    label.hide();
    this.map.addOverlay(label);

    this.entries.push({
      name,
      polyline,
      halo,
      label,
      bdPoints: points,
      baseColor: color,
      baseWeight,
      zIndex: 10 + index * 2,
    });
  }

  /** 鼠标悬停名牌时：只调整线条样式，不动名牌（不会丢失 mouseout）。 */
  hoverRoute(index: number, isOn: boolean) {
    this.hoveredIndex = isOn ? index : null;
    this.applyLineStyles();
  }

  /** 点击名牌：切换聚焦状态。聚焦时仅保留当前名牌。 */
  focusRoute(index: number) {
    this.suppressNextMapClick = true;
    setTimeout(() => { this.suppressNextMapClick = false; }, 0);
    this.focusedIndex = this.focusedIndex === index ? null : index;
    this.applyLineStyles();
    this.applyLabelVisibility();
  }

  /** 点击地图空白处时由地图的 click 事件调用：退出聚焦。 */
  handleMapClick() {
    if (this.suppressNextMapClick) {
      this.suppressNextMapClick = false;
      return;
    }
    if (this.focusedIndex === null) return;
    this.focusedIndex = null;
    this.applyLineStyles();
    this.applyLabelVisibility();
    this.updateAll();
  }

  /** 按照当前聚焦状态显示/隐藏名牌。 */
  private applyLabelVisibility() {
    for (let i = 0; i < this.entries.length; i++) {
      try {
        if (this.focusedIndex === null || i === this.focusedIndex) {
          this.entries[i].label.show();
        } else {
          this.entries[i].label.hide();
        }
      } catch (_) { /* ignore per-label errors */ }
    }
  }

  /** 把当前悬停/聚焦状态同步到所有线路上 */
  private applyLineStyles() {
    const activeIndex = this.focusedIndex !== null ? this.focusedIndex : this.hoveredIndex;
    const isDimming = activeIndex !== null;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const isActive = i === activeIndex;
      if (isActive) {
        // BMap.Polyline 不提供 setZIndex()，这里通过“移除后重新添加”让它绘制在最上层
        this.moveRouteToTop(entry);
        entry.polyline.setStrokeWeight(entry.baseWeight + 4);
        entry.polyline.setStrokeOpacity(1);
        entry.halo.setStrokeOpacity(0.95);
      } else {
        entry.polyline.setStrokeWeight(entry.baseWeight);
        if (isDimming) {
          // 有线路被高亮时，其余线路淡出
          entry.polyline.setStrokeOpacity(0.2);
          entry.halo.setStrokeOpacity(0.3);
        } else {
          entry.polyline.setStrokeOpacity(0.9);
          entry.halo.setStrokeOpacity(0.9);
        }
      }
    }
  }
  /**
   * Re-evaluate all labels: pick collision-free positions from
   * multiple candidates along each route, with vertical offset fallback.
   */
  updateAll() {
    // 任何一次地图状态变化都先重放当前高亮，保证高亮状态不丢失
    this.applyLineStyles();

    const zoom = this.map.getZoom();
    const bounds = this.map.getBounds();

    if (zoom < this.minZoomForLabel) {
      for (const entry of this.entries) entry.label.hide();
      return;
    }

    const baseSize = 13;
    const size = Math.round(baseSize + (zoom - this.minZoomForLabel) * 0.8);
    const clampedSize = Math.min(Math.max(size, 10), 22);
    const charWidth = clampedSize * 0.6;
    const labelHeight = clampedSize + 10;

    type PixelPt = { x: number; y: number; point: any };
    type RoutePlan = {
      entry: any;
      candidates: PixelPt[];
      midPx: { x: number; y: number };
    };

    const plans: RoutePlan[] = [];
    const occupied: Array<{ l: number; r: number; t: number; b: number }> = [];

    for (const entry of this.entries) {
      const pts = entry.bdPoints;
      const routeBounds = entry.polyline.getBounds();
      if (!routeBounds || !bounds.intersects(routeBounds)) {
        entry.label.hide();
        continue;
      }

      const visible: Array<{ point: any; idx: number }> = [];
      const coarse = Math.max(1, Math.floor(pts.length / 40));
      for (let i = 0; i < pts.length; i += coarse) {
        if (bounds.containsPoint(pts[i])) {
          visible.push({ point: pts[i], idx: i });
        }
      }
      if (visible.length === 0) {
        const midIdx = Math.floor(pts.length / 2);
        if (bounds.containsPoint(pts[midIdx])) {
          visible.push({ point: pts[midIdx], idx: midIdx });
        } else {
          entry.label.hide();
          continue;
        }
      }

      const candidates: PixelPt[] = [];
      const maxCand = 7;
      const cStep = Math.max(1, Math.floor(visible.length / (maxCand + 1)));
      for (let i = 0; i < visible.length && candidates.length < maxCand; i += cStep) {
        const px = this.map.pointToOverlayPixel(visible[i].point);
        candidates.push({ x: Math.round(px.x), y: Math.round(px.y), point: visible[i].point });
      }

      const mid = visible[Math.floor(visible.length / 2)];
      const midPx = this.map.pointToOverlayPixel(mid.point);

      plans.push({
        entry,
        candidates,
        midPx: { x: Math.round(midPx.x), y: Math.round(midPx.y) },
      });
    }

    // Greedy label placement: try each candidate with vertical offsets
    for (const plan of plans) {
      const entry = plan.entry;
      const labelWidth = entry.name.length * charWidth + 24;

      let bestCand: PixelPt | null = null;
      let bestOffsetY = 0;
      let bestOverlap = Infinity;
      let bestDist = Infinity;

      const offsets = [0, -24, 24, -48, 48];

      for (const cand of plan.candidates) {
        for (const offY of offsets) {
          // Test rectangle centered on the candidate point
          const halfW = labelWidth / 2;
          const halfH = labelHeight / 2;
          const l = cand.x - halfW;
          const r = cand.x + halfW;
          const t = cand.y + offY - halfH;
          const b = cand.y + offY + halfH;

          let overlapCount = 0;
          for (const occ of occupied) {
            if (l < occ.r && r > occ.l && t < occ.b && b > occ.t) {
              overlapCount++;
            }
          }

          const dist = Math.abs(cand.x - plan.midPx.x) + Math.abs(cand.y + offY - plan.midPx.y);
          const isBetter =
            overlapCount < bestOverlap ||
            (overlapCount === bestOverlap && Math.abs(offY) < Math.abs(bestOffsetY)) ||
            (overlapCount === bestOverlap && offY === bestOffsetY && dist < bestDist);

          if (isBetter) {
            bestOverlap = overlapCount;
            bestCand = cand;
            bestOffsetY = offY;
            bestDist = dist;
          }
        }
      }

      if (bestCand) {
        entry.label.setPosition(bestCand.point);
        // Center the label on the candidate point (plus vertical offset).
        // The full label width/height is estimated from text length + padding + border.
        entry.label.setOffset(new BMap.Size(-labelWidth / 2, bestOffsetY - labelHeight / 2));
        entry.label.setStyle({ fontSize: clampedSize + "px" });
        entry.label.show();

        // Record the centered pixel bounding box for subsequent overlap detection.
        const halfW = labelWidth / 2;
        const halfH = labelHeight / 2;
        occupied.push({
          l: bestCand.x - halfW,
          r: bestCand.x + halfW,
          t: bestCand.y + bestOffsetY - halfH,
          b: bestCand.y + bestOffsetY + halfH,
        });
      }
    }

    // 聚焦状态下，仅保留当前名牌
    this.applyLabelVisibility();
  }

  /** BMap.Polyline 不提供 setZIndex()，通过重绘让某条线路置顶显示 */
  private moveRouteToTop(entry: any) {
    const map = this.map;
    if (!map) return;
    map.removeOverlay(entry.halo);
    map.removeOverlay(entry.polyline);
    map.addOverlay(entry.halo);
    map.addOverlay(entry.polyline);
  }

  /** Remove all managed overlays. */
  clearAll() {
    for (const entry of this.entries) {
      this.map.removeOverlay(entry.halo);
      this.map.removeOverlay(entry.polyline);
      this.map.removeOverlay(entry.label);
    }
    this.entries = [];
    this.hoveredIndex = null;
    this.focusedIndex = null;
    this.suppressNextMapClick = false;
  }
}

// ── BMap initialisation & event handling ────────────────────────
let lineManager: RouteLabelManager | null = null;

// Buffer for routes that arrive before BMap is ready
const pendingRoutes: Array<{ name: string; bdPoints: any[] }> = [];

script.onload = function () {
  console.log("BMap loaded");
  map = new BMap.Map("allmap", { minZoom: 10, maxZoom: 21 });
  const point = new BMap.Point(121.47519, 31.228833);
  map.centerAndZoom(point, 15);
  map.enableScrollWheelZoom(true);
  map.addControl(new BMap.ScaleControl());

  lineManager = new RouteLabelManager(map);

  // Flush any routes that were queued before map initialisation
  for (const r of pendingRoutes) {
    lineManager.addRoute(r.name, r.bdPoints);
  }
  pendingRoutes.splice(0);
  lineManager.updateAll();
};

const onEvent = new Channel<BusRouteEvent>();
onEvent.onmessage = (message) => {
  if (message.event === "add") {
    const data = message.data;
    const bdPoints: Array<any> = [];
    for (const coord of data.path) {
      const bd09 = (coordtransform as any).gcj02tobd09(coord.lon, coord.lat);
      bdPoints.push(new BMap.Point(bd09[0], bd09[1]));
    }
    if (lineManager) {
      lineManager.addRoute(data.name, bdPoints);
      lineManager.updateAll();
    } else {
      // Queue until BMap script finishes loading
      pendingRoutes.push({ name: data.name, bdPoints });
    }
  }
};
