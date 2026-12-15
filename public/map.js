(function () {
  'use strict';

  const LAND = window.DF_WORLD || [];

  function project(lng, lat, w, h) {
    return [((lng + 180) / 360) * w, ((90 - lat) / 180) * h];
  }

  function drawMap(canvas, markers, opts) {
    if (!canvas) return;
    opts = opts || {};
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(rect.width, 300);
    const cssH = Math.max(rect.height, 180);

    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // background
    const g = ctx.createLinearGradient(0, 0, cssW, cssH);
    g.addColorStop(0, '#120e08');
    g.addColorStop(1, '#0b0906');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, cssW, cssH);

    // graticule
    ctx.strokeStyle = 'rgba(224,168,62,0.10)';
    ctx.lineWidth = 1;
    for (let lon = -150; lon <= 150; lon += 30) {
      const x = ((lon + 180) / 360) * cssW;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssH);
      ctx.stroke();
    }
    for (let lat = -60; lat <= 60; lat += 30) {
      const y = ((90 - lat) / 180) * cssH;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(cssW, y);
      ctx.stroke();
    }

    // land outlines
    ctx.fillStyle = 'rgba(224,168,62,0.15)';
    ctx.strokeStyle = 'rgba(224,168,62,0.34)';
    ctx.lineWidth = 0.6;
    for (let r = 0; r < LAND.length; r++) {
      const ring = LAND[r];
      ctx.beginPath();
      for (let i = 0; i < ring.length; i += 2) {
        const p = project(ring[i], ring[i + 1], cssW, cssH);
        if (i === 0) ctx.moveTo(p[0], p[1]);
        else ctx.lineTo(p[0], p[1]);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // markers
    const now = performance.now();
    for (let i = 0; i < (markers || []).length; i++) {
      const m = markers[i];
      if (!m || typeof m.lat !== 'number' || typeof m.lng !== 'number') continue;
      const p = project(m.lng, m.lat, cssW, cssH);
      const x = p[0];
      const y = p[1];
      const phase = opts.animated ? (now + (m.phase || 0)) / 420 : 0;
      const pulse = (Math.sin(phase) + 1) / 2;

      ctx.strokeStyle = 'rgba(224,168,62,0.20)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(cssW, y);
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssH);
      ctx.stroke();

      if (opts.animated && m.pulse !== false) {
        ctx.beginPath();
        ctx.arc(x, y, 8 + pulse * 14, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(224,168,62,' + (0.55 - pulse * 0.45).toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      const color = m.color || '#E0A83E';
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#0D0A06';
      ctx.lineWidth = 2;
      ctx.stroke();

      if (m.label) {
        ctx.font = '600 11px Inter, system-ui, sans-serif';
        const tw = ctx.measureText(m.label).width;
        const lx = Math.min(Math.max(x + 10, 4), Math.max(cssW - tw - 14, 4));
        const ly = Math.min(Math.max(y - 10, 14), cssH - 8);
        ctx.fillStyle = 'rgba(13,10,6,0.85)';
        ctx.fillRect(lx - 6, ly - 11, tw + 12, 18);
        ctx.fillStyle = '#F5EFE3';
        ctx.fillText(m.label, lx, ly + 1);
      }
    }

    if (canvas._dfRaf) cancelAnimationFrame(canvas._dfRaf);
    if (opts.animated) {
      canvas._dfRaf = requestAnimationFrame(function () {
        drawMap(canvas, markers, opts);
      });
    }
  }

  window.DFMAP = { drawMap: drawMap, project: project };
})();
