(() => {
  "use strict";
  const S = ["positif", "netral", "negatif"];
  const LABEL = { positif: "Positif", netral: "Netral", negatif: "Negatif" };
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const color = (s) => css({ positif: "--pos", netral: "--neu", negatif: "--neg" }[s]);
  const $ = (id) => document.getElementById(id);
  const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = new Intl.NumberFormat("id-ID");
  const pct = (x) => (x * 100).toLocaleString("id-ID", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const monthLabel = (m) => `${MONTHS[+m.slice(5, 7) - 1]} ${m.slice(2, 4)}`;

  const state = {
    video: "",
    sentiment: "",
    start: "",
    end: "",
    range: "all",
    chartMode: "bar",
    search: "",
    sortKey: "total",
    sortDir: -1,
    bounds: null,
    last: null,
  };

  // ---------------------------------------------------------------- theme
  const savedTheme = localStorage.getItem("tvums_theme");
  if (savedTheme === "light" || savedTheme === "dark") {
    document.documentElement.setAttribute("data-theme", savedTheme);
  }
  $("btn-theme").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("tvums_theme", next);
    if (state.last) redrawCharts(state.last);
  });

  // ---------------------------------------------------------------- filters
  function applyRange(range) {
    state.range = range;
    document.querySelectorAll(".seg-range button").forEach((b) => b.classList.toggle("on", b.dataset.range === range));
    if (range === "all" || !state.bounds?.max) {
      state.start = "";
      state.end = "";
    } else {
      const end = new Date(state.bounds.max + "T00:00:00");
      const start = new Date(end.getTime() - (+range) * 864e5);
      state.start = start.toISOString().slice(0, 10);
      state.end = state.bounds.max;
    }
    $("f-start").value = state.start;
    $("f-end").value = state.end;
    load();
  }

  document.querySelectorAll(".seg-range button").forEach((b) =>
    b.addEventListener("click", () => applyRange(b.dataset.range))
  );

  document.querySelectorAll(".seg-sent button").forEach((b) =>
    b.addEventListener("click", () => {
      state.sentiment = b.dataset.sentiment;
      document.querySelectorAll(".seg-sent button").forEach((x) => x.classList.toggle("on", x === b));
      load();
    })
  );

  $("f-video").addEventListener("change", (e) => {
    state.video = e.target.value;
    load();
  });

  ["f-start", "f-end"].forEach((id) =>
    $(id).addEventListener("change", () => {
      state.start = $("f-start").value;
      state.end = $("f-end").value;
      state.range = "custom";
      document.querySelectorAll(".seg-range button").forEach((b) => b.classList.remove("on"));
      load();
    })
  );

  $("btn-reset").addEventListener("click", () => {
    state.video = "";
    state.sentiment = "";
    state.start = "";
    state.end = "";
    state.range = "all";
    state.search = "";
    $("f-video").value = "";
    $("f-start").value = "";
    $("f-end").value = "";
    $("video-search").value = "";
    document.querySelectorAll(".seg-range button").forEach((b) => b.classList.toggle("on", b.dataset.range === "all"));
    document.querySelectorAll(".seg-sent button").forEach((b) => b.classList.toggle("on", b.dataset.sentiment === ""));
    load();
  });

  $("btn-refresh").addEventListener("click", () => load(true));

  $("btn-export").addEventListener("click", () => {
    if (!state.last?.all_videos?.length) return;
    const cols = ["video_id", "title", "total", "positif", "netral", "negatif", "net_score", "neg_pct", "url"];
    const lines = [cols.join(",")];
    state.last.all_videos.forEach((v) => {
      lines.push(cols.map((c) => `"${String(v[c] ?? "").replace(/"/g, '""')}"`).join(","));
    });
    const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `tvums-sentimen-${state.last.batch?.run_id || "export"}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $("toggle-table").addEventListener("click", (e) => {
    const show = $("trend-table").hidden;
    $("trend-table").hidden = !show;
    $("trend").hidden = show;
    e.target.textContent = show ? "Lihat grafik" : "Lihat tabel";
    e.target.setAttribute("aria-pressed", String(show));
  });

  $("mode-bar").addEventListener("click", () => {
    state.chartMode = "bar";
    $("mode-bar").classList.add("on");
    $("mode-line").classList.remove("on");
    if (state.last) drawTrend(state.last.trend);
  });

  $("mode-line").addEventListener("click", () => {
    state.chartMode = "line";
    $("mode-line").classList.add("on");
    $("mode-bar").classList.remove("on");
    if (state.last) drawTrend(state.last.trend);
  });

  $("video-search").addEventListener("input", (e) => {
    state.search = e.target.value.trim().toLowerCase();
    if (state.last) renderAllVideos(state.last.all_videos || []);
  });

  document.querySelectorAll("#all-videos th.sortable").forEach((th) => {
    th.addEventListener("click", () => {
      const k = th.dataset.sort;
      if (state.sortKey === k) state.sortDir *= -1;
      else {
        state.sortKey = k;
        state.sortDir = k === "title" ? 1 : -1;
      }
      if (state.last) renderAllVideos(state.last.all_videos || []);
    });
  });

  async function load(force = false) {
    const q = new URLSearchParams();
    if (state.video) q.set("video", state.video);
    if (state.sentiment) q.set("sentiment", state.sentiment);
    if (state.start) q.set("start", state.start);
    if (state.end) q.set("end", state.end);
    if (force) q.set("refresh", "1");
    try {
      const res = await fetch(`/api/summary?${q}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      render(await res.json());
    } catch (err) {
      $("freshness").innerHTML = `<strong>Data gagal dimuat</strong>${esc(err.message)}`;
    }
  }

  // ---------------------------------------------------------------- render
  function render(d) {
    state.last = d;
    state.bounds = d.date_bounds;

    const sel = $("f-video");
    if (sel.options.length <= 1) {
      d.video_options.forEach((o) => sel.add(new Option(`${o.title} (${o.video_id})`, o.video_id)));
    }

    const b = d.batch;
    $("freshness").innerHTML = b
      ? `<span class="pulse-dot"></span><span>Batch <strong>${esc(b.run_id)}</strong></span>`
      : `<span class="pulse-dot" style="background:var(--neg);box-shadow:none"></span><span>Belum ada batch</span>`;

    const hm = $("hero-meta");
    if (hm) {
      const aud = (d.audit || [])[0];
      const ok = aud && aud.status === "OK";
      hm.innerHTML = b
        ? `<div class="tel-item"><span class="tel-label">Kanal &amp; Sumber</span><span class="tel-val">${esc(b.channel)} · ${b.source === "ytdlp" ? "yt-dlp" : "YouTube API"}</span></div>
           <div class="tel-item"><span class="tel-label">Sinkronisasi (WIB)</span><span class="tel-val">${esc(wib(b.fetched_at))}</span></div>
           <div class="tel-item"><span class="tel-label">Rentang Komentar</span><span class="tel-val">${esc(b.earliest_comment_date ?? "-")} → ${esc(b.latest_comment_date ?? "-")}</span></div>
           <div class="tel-item"><span class="tel-label">Integritas Data</span><span class="tel-val ${ok ? "ok" : "bad"}">${aud ? (ok ? "✓ N Cocok (5/5)" : `✕ ${esc(aud.status)}`) : "-"}</span></div>`
        : `<div class="tel-item"><span class="tel-label">Status</span><span class="tel-val">Menunggu data batch</span></div>`;
    }

    const k = d.kpi;
    const shareBatch = k.total_batch ? `${pct(k.komentar / k.total_batch)}% dari total batch` : "komentar sampel terambil";
    const nsSign = k.net_score > 0 ? "+" : "";
    const nsColor = k.net_score > 10 ? "var(--ok)" : k.net_score < 0 ? "var(--neg)" : "var(--ink-2)";

    $("kpis").innerHTML = [
      kpi("Total Komentar", fmt.format(k.komentar), "", shareBatch),
      kpi("Video Aktif", fmt.format(k.video), "", `Rata-rata ${k.avg_per_video} komentar/video`),
      ...S.map((s) =>
        kpi(LABEL[s], pct(k[`pct_${s}`]), "%", `${fmt.format(k[`n_${s}`])} komentar`, color(s), k[`pct_${s}`] * 100)
      ),
      kpi("Net Score", `${nsSign}${k.net_score}`, " pt", "Indeks (Positif − Negatif)", nsColor),
    ].join("");

    $("legend").innerHTML = S.map((s) => `<span><i style="background:${color(s)}"></i>${LABEL[s]}</span>`).join("");

    redrawCharts(d);

    $("trend-table").innerHTML = table(
      ["Bulan", ...S.map((s) => LABEL[s]), "Total", "Negatif (%)", "Net Score"],
      d.trend.map((r) => {
        const tot = S.reduce((a, s) => a + r[s], 0);
        const negP = tot ? `${((r.negatif / tot) * 100).toFixed(1)}%` : "0.0%";
        const ns = tot ? `${(((r.positif - r.negatif) / tot) * 100).toFixed(1)}` : "0.0";
        return [monthLabel(r.month), ...S.map((s) => r[s]), tot, negP, ns];
      }),
      [1, 2, 3, 4, 5, 6]
    );

    fillBody(
      "insights",
      d.insights.map((r, i) => `<tr><td class="nowrap">${i + 1} · ${esc(r.fokus)}</td><td>${esc(r.temuan)}</td><td>${esc(r.langkah)}</td></tr>`),
      3
    );

    const negList = d.negative_videos || [];
    $("neg-badge").textContent = `${negList.length} video`;
    fillBody(
      "neg",
      negList.map(
        (v) =>
          `<tr><td class="title">${vlink(v)}</td><td><code>${esc(v.video_id)}</code></td><td class="num">${fmt.format(v.total)}</td><td class="num" style="color:var(--neg);font-weight:600">${fmt.format(v.negatif)}</td><td class="num">${v.neg_pct}%</td></tr>`
      ),
      5,
      "Tidak ada komentar berlabel negatif pada filter ini."
    );

    fillBody(
      "top",
      (d.top_videos || []).map(
        (v, idx) =>
          `<tr><td class="num muted">${idx + 1}</td><td class="title">${vlink(v)}</td><td class="num">${fmt.format(v.total)}</td><td>${bar100(v)}</td><td class="num">${v.net_score > 0 ? "+" : ""}${v.net_score}</td></tr>`
      ),
      5
    );

    renderAllVideos(d.all_videos || []);
    renderQuality(b);
    renderAudit(d.audit || []);
  }

  function redrawCharts(d) {
    drawTrend(d.trend || []);
    drawDonut(d.kpi);
    drawWeekday(d.weekday || []);
  }

  function renderAllVideos(list) {
    const q = state.search;
    let filtered = q
      ? list.filter((v) => v.title.toLowerCase().includes(q) || v.video_id.toLowerCase().includes(q))
      : [...list];

    filtered.sort((a, b) => {
      const av = a[state.sortKey];
      const bv = b[state.sortKey];
      if (typeof av === "string") return av.localeCompare(bv) * state.sortDir;
      return (av - bv) * state.sortDir;
    });

    fillBody(
      "all-videos",
      filtered.map(
        (v) =>
          `<tr>
            <td class="title">${vlink(v)}</td>
            <td><code>${esc(v.video_id)}</code></td>
            <td class="num"><strong>${fmt.format(v.total)}</strong></td>
            <td class="num" style="color:var(--pos)">${fmt.format(v.positif)}</td>
            <td class="num">${fmt.format(v.netral)}</td>
            <td class="num" style="color:var(--neg)">${fmt.format(v.negatif)}</td>
            <td class="num">${v.net_score > 0 ? "+" : ""}${v.net_score}</td>
            <td>${bar100(v)}</td>
          </tr>`
      ),
      8,
      "Tidak ada video yang cocok dengan pencarian."
    );
  }

  const kpi = (label, value, unit, foot, dot, barPct) => `
    <div class="kpi glass-card">
      <div class="label">${dot ? `<i class="dot" style="background:${dot}"></i>` : ""}${label}</div>
      <div class="value">${value}${unit ? `<small>${unit}</small>` : ""}</div>
      <div class="foot">${foot}</div>
      ${typeof barPct === "number" ? `<div class="kpi-bar"><span style="width:${Math.min(100, Math.max(0, barPct))}%;background:${dot}"></span></div>` : ""}
    </div>`;

  const vlink = (v) => `<a href="${esc(v.url)}" title="${esc(v.title)}" target="_blank" rel="noopener">${esc(v.title)}</a>`;

  const bar100 = (v) =>
    `<div class="bar100" title="${S.map((s) => `${LABEL[s]} ${v[s]}`).join(" · ")}">${S.filter((s) => v[s] > 0)
      .map((s) => `<span style="flex:${v[s]};background:${color(s)}"></span>`)
      .join("")}</div>`;

  function fillBody(id, rows, cols, emptyMsg = "Tidak ada data pada filter ini.") {
    $(id).querySelector("tbody").innerHTML = rows.length ? rows.join("") : `<tr><td class="empty" colspan="${cols}">${emptyMsg}</td></tr>`;
  }

  function table(head, rows, numCols = []) {
    return `<table><thead><tr>${head.map((h, i) => `<th class="${numCols.includes(i) ? "num" : ""}">${h}</th>`).join("")}</tr></thead><tbody>${rows
      .map((r) => `<tr>${r.map((c, i) => `<td class="${numCols.includes(i) ? "num" : ""}">${esc(c)}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
  }

  function wib(ts) {
    if (!ts) return "-";
    const t = new Date(ts);
    return isNaN(t) ? ts : t.toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  }

  function renderQuality(b) {
    if (!b) return fillBody("quality", [], 3);
    const rows = [
      ["Sumber", `YouTube ${b.channel} · ${b.source === "ytdlp" ? "yt-dlp" : "YouTube Data API"}`, "Komentar publik tingkat atas, tanpa balasan"],
      ["Terakhir diambil", `${wib(b.fetched_at)} WIB`, "Waktu ingestion batch terbaru"],
      ["Video dipindai / diproses", `${b.videos_seen} / ${b.videos_processed}`, "Batas sampel, bukan seluruh video kanal"],
      ["Video dengan komentar", b.videos_with_comments, "Video yang berkontribusi pada agregat"],
      ["Rentang tanggal komentar", `${b.earliest_comment_date ?? "-"} s.d. ${b.latest_comment_date ?? "-"}`, "Tanggal publikasi komentar"],
      ["Batas per video / galat", `${b.max_comments_per_video} / ${b.ingest_errors}`, "Sampling dapat melewatkan komentar lain"],
      ["Model Klasifikasi", b.model, "Kamus leksikon (+negasi 2 token)"],
    ];
    fillBody("quality", rows.map((r) => `<tr><td>${esc(r[0])}</td><td><strong>${esc(r[1])}</strong></td><td class="muted">${esc(r[2])}</td></tr>`), 3);
  }

  function renderAudit(audits) {
    const a = audits[0];
    if (!a) {
      $("checkpoints").innerHTML = "";
      $("audit-note").textContent = "Belum ada hasil verifikasi.";
      $("audit-history").innerHTML = "";
      return;
    }
    const pts = [
      ["1. Sumber", "source-summary", a.source_n],
      ["2. Mentah", "bronze JSONL", a.raw_lines],
      ["3. Bersih", "ID unik silver", a.cleaned_unique],
      ["4. Agregat", "CSV gold", a.csv_total],
      ["5. Saji", "S3 serving JSON", a.serving_total],
    ];
    $("checkpoints").innerHTML = pts
      .map(([t, l, n]) => {
        const ok = n === a.source_n;
        return `<li><div class="lbl"><strong>${t}</strong><br>${l}</div><div class="n">${n ?? "-"}</div><div class="st ${ok ? "ok" : "bad"}">${ok ? "✓ cocok" : "✕ beda"}</div></li>`;
      })
      .join("");
    $("audit-note").textContent = `Run ${a.run_id} · status ${a.status} · ditolak pembersih: ${a.rejected ?? 0}. Kecocokan N membuktikan integritas pipeline tanpa data hilang/ganda.`;

    if (audits.length > 1) {
      $("audit-history").innerHTML =
        `<p class="small muted" style="margin:8px 0 4px">Riwayat ${audits.length} run terakhir:</p>` +
        table(
          ["Run ID", "Sumber N", "Serving", "Ditolak", "Status"],
          audits.slice(0, 5).map((r) => [r.run_id, r.source_n, r.serving_total, r.rejected ?? 0, r.status]),
          [1, 2, 3]
        );
    } else {
      $("audit-history").innerHTML = "";
    }
  }

  // ------------------------------------------------------- donut & meter
  function drawDonut(k) {
    const el = $("donut-chart");
    const meter = $("sentiment-meter");
    const total = k.komentar || 0;
    const size = 176;
    const cx = size / 2, cy = size / 2, r = 64, stroke = 20;
    const circ = 2 * Math.PI * r;

    if (!total) {
      el.innerHTML = `<svg width="${size}" height="${size}"><circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--grid)" stroke-width="${stroke}"/></svg><div class="donut-center"><strong>0</strong><span>Komentar</span></div>`;
    } else {
      let offset = 0;
      const arcs = S.map((s) => {
        const val = k[`n_${s}`] || 0;
        const frac = val / total;
        const dash = frac * circ;
        const gap = val > 0 && val < total ? 3 : 0;
        const seg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color(s)}" stroke-width="${stroke}" stroke-dasharray="${Math.max(0, dash - gap)} ${circ}" stroke-dashoffset="${-offset}" stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})"><title>${LABEL[s]}: ${fmt.format(val)} (${pct(frac)}%)</title></circle>`;
        offset += dash;
        return seg;
      }).join("");
      el.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${arcs}</svg><div class="donut-center"><strong>${fmt.format(total)}</strong><span>Komentar</span></div>`;
    }

    const ns = k.net_score || 0;
    const badgeCls = ns >= 15 ? "ns-good" : ns < 0 ? "ns-warn" : "ns-mid";
    const badgeTxt = ns >= 15 ? "Sentimen Baik" : ns < 0 ? "Perlu Perhatian" : "Cenderung Netral";

    meter.innerHTML =
      S.map((s) => {
        const p = (k[`pct_${s}`] || 0) * 100;
        return `<div class="meter-row">
          <div class="meter-head"><span>${LABEL[s]}</span><span><strong>${fmt.format(k[`n_${s}`] || 0)}</strong> (${p.toFixed(1)}%)</span></div>
          <div class="meter-track"><div class="meter-fill" style="width:${p}%;background:${color(s)}"></div></div>
        </div>`;
      }).join("") +
      `<div class="net-score-card">
        <div><div class="muted" style="font-size:11px">Net Sentiment Score</div><div class="ns-val">${ns > 0 ? "+" : ""}${ns}</div></div>
        <span class="ns-badge ${badgeCls}">${badgeTxt}</span>
      </div>`;
  }

  // ------------------------------------------------------- weekday chart
  function drawWeekday(rows) {
    const el = $("weekday-chart");
    if (!rows.length || rows.every((r) => r.total === 0)) {
      el.innerHTML = `<p class="empty">Tidak ada data aktivitas harian pada filter ini.</p>`;
      return;
    }
    const W = Math.max(300, el.clientWidth || 480), H = 205, m = { t: 10, r: 10, b: 26, l: 34 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const tickStep = niceStep(Math.max(...rows.map((r) => r.total), 1) / 3);
    const max = tickStep * 3;
    const step = iw / rows.length, bw = Math.min(34, step * 0.56);
    const y = (v) => m.t + ih - (v / max) * ih;

    let svg = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg"><g class="axis">`;
    [0, 1, 2, 3].forEach((i) => {
      const t = i * tickStep;
      svg += `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/><text x="${m.l - 6}" y="${y(t) + 4}" text-anchor="end">${fmt.format(t)}</text>`;
    });
    rows.forEach((r, i) => {
      svg += `<text x="${m.l + step * i + step / 2}" y="${H - 6}" text-anchor="middle">${r.day}</text>`;
    });
    svg += `</g>`;

    let hits = "";
    rows.forEach((r, i) => {
      const x = m.l + step * i + (step - bw) / 2;
      let acc = 0;
      const segs = S.filter((s) => r[s] > 0);
      let g = `<g class="col">`;
      segs.forEach((s, j) => {
        const y0 = y(acc), y1 = y(acc + r[s]);
        acc += r[s];
        const gap = j < segs.length - 1 ? 2 : 0;
        const h = Math.max(1, y0 - y1 - gap);
        g += j === segs.length - 1
          ? roundedTop(x, y1, bw, h, Math.min(4, h, bw / 2), color(s))
          : `<rect x="${x}" y="${y1 + gap}" width="${bw}" height="${h}" fill="${color(s)}"/>`;
      });
      g += `</g>`;
      svg += g;
      hits += `<rect class="hit" data-i="${i}" x="${m.l + step * i}" y="${m.t}" width="${step}" height="${ih}"/>`;
    });

    el.innerHTML = svg + hits + `</svg>`;
    el.querySelectorAll(".hit").forEach((h) => {
      h.addEventListener("mousemove", (e) => {
        const r = rows[+h.dataset.i];
        showTip(e, `Hari ${r.day}`, r);
      });
      h.addEventListener("mouseleave", hideTip);
    });
  }

  // ------------------------------------------------------- trend bar / line
  function drawTrend(rows) {
    const el = $("trend");
    if (!rows.length) {
      el.innerHTML = `<p class="empty">Tidak ada komentar pada periode ini.</p>`;
      return;
    }
    const W = Math.max(320, el.clientWidth || 640), H = 260, m = { t: 10, r: 12, b: 26, l: 38 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const maxVal = state.chartMode === "bar"
      ? Math.max(...rows.map((r) => S.reduce((a, s) => a + r[s], 0)), 1)
      : Math.max(...rows.flatMap((r) => S.map((s) => r[s])), 1);
    const tickStep = niceStep(maxVal / 4);
    const max = tickStep * 4;
    const step = iw / rows.length, bw = Math.max(4, Math.min(36, step * 0.58));
    const y = (v) => m.t + ih - (v / max) * ih;
    const ticks = [0, 1, 2, 3, 4].map((i) => i * tickStep);
    const labelEvery = Math.ceil(rows.length / Math.max(1, Math.floor(iw / 56)));

    let svg = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg"><g class="axis">`;
    ticks.forEach((t) => {
      svg += `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/><text x="${m.l - 6}" y="${y(t) + 4}" text-anchor="end">${fmt.format(t)}</text>`;
    });
    rows.forEach((r, i) => {
      if (i % labelEvery === 0) {
        svg += `<text x="${m.l + step * i + step / 2}" y="${H - 6}" text-anchor="middle">${monthLabel(r.month)}</text>`;
      }
    });
    svg += `</g>`;

    let hits = "";
    if (state.chartMode === "bar") {
      rows.forEach((r, i) => {
        const x = m.l + step * i + (step - bw) / 2;
        let acc = 0;
        let g = `<g class="col">`;
        const segs = S.filter((s) => r[s] > 0);
        segs.forEach((s, j) => {
          const y0 = y(acc), y1 = y(acc + r[s]);
          acc += r[s];
          const gap = j < segs.length - 1 ? 2 : 0;
          const h = Math.max(1, y0 - y1 - gap);
          g += j === segs.length - 1
            ? roundedTop(x, y1, bw, h, Math.min(4, h, bw / 2), color(s))
            : `<rect x="${x}" y="${y1 + gap}" width="${bw}" height="${h}" fill="${color(s)}"/>`;
        });
        g += `</g>`;
        svg += g;
        hits += `<rect class="hit" data-i="${i}" x="${m.l + step * i}" y="${m.t}" width="${step}" height="${ih}"/>`;
      });
    } else {
      S.forEach((s) => {
        const pts = rows.map((r, i) => `${m.l + step * i + step / 2},${y(r[s])}`);
        svg += `<polyline fill="none" stroke="${color(s)}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(" ")}"/>`;
        rows.forEach((r, i) => {
          svg += `<circle cx="${m.l + step * i + step / 2}" cy="${y(r[s])}" r="4" fill="${color(s)}" stroke="var(--bg-base)" stroke-width="1.5"/>`;
        });
      });
      rows.forEach((_, i) => {
        hits += `<rect class="hit" data-i="${i}" x="${m.l + step * i}" y="${m.t}" width="${step}" height="${ih}"/>`;
      });
    }

    el.innerHTML = svg + hits + `</svg>`;
    el.querySelectorAll(".hit").forEach((h) => {
      h.addEventListener("mousemove", (e) => {
        const r = rows[+h.dataset.i];
        showTip(e, monthLabel(r.month), r);
      });
      h.addEventListener("mouseleave", hideTip);
    });
  }

  function roundedTop(x, yTop, w, h, r, fill) {
    return `<path fill="${fill}" d="M${x},${yTop + h} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + w - r} Q${x + w},${yTop} ${x + w},${yTop + r} V${yTop + h} Z"/>`;
  }

  function niceStep(v) {
    if (v <= 1) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / p;
    return Math.max(1, (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p);
  }

  function showTip(e, title, r) {
    const t = $("tooltip");
    const total = S.reduce((a, s) => a + (r[s] || 0), 0);
    t.innerHTML =
      `<strong>${esc(title)} · ${fmt.format(total)} komentar</strong>` +
      S.map((s) => `<div class="row"><span><i style="background:${color(s)}"></i>${LABEL[s]}</span><span>${fmt.format(r[s] || 0)}</span></div>`).join("");
    t.hidden = false;
    const x = Math.min(e.clientX + 14, window.innerWidth - t.offsetWidth - 8);
    const y = Math.min(e.clientY + 14, window.innerHeight - t.offsetHeight - 8);
    t.style.left = `${x}px`;
    t.style.top = `${y}px`;
  }

  function hideTip() {
    $("tooltip").hidden = true;
  }

  window.addEventListener("resize", () => state.last && redrawCharts(state.last));
  document.querySelectorAll(".nav-link").forEach((link) => {
    link.addEventListener("click", () => {
      document.querySelectorAll(".nav-link").forEach((l) => l.classList.remove("active"));
      link.classList.add("active");
    });
  });
  load();
})();
