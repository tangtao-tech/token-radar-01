(() => {
  const DATA = window.RADAR_DATA || window.RADAR;
  const META = window.RADAR_META;
  if (!DATA || !META) return;

  const state = {
    search: '',
    category: '',
    chain: '',
    capital: '',
    risk: '',
    wlOnly: false,
    posEvOnly: false,
    sortKey: 'rank',
    sortAsc: true,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtUsd = (n) => {
    if (n == null || !Number.isFinite(n)) return '--';
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
    return `${sign}$${abs.toFixed(abs < 100 ? 2 : 0)}`;
  };
  const fmtPct = (n, plus = true) => {
    if (n == null || !Number.isFinite(n)) return '--';
    return `${plus && n > 0 ? '+' : ''}${n.toFixed(1)}%`;
  };

  function initHeaderAndKpis() {
    $('asOfBadge').textContent = `Snapshot: ${DATA.as_of}`;
    $('wlBadge').textContent = `Watchlist: ${META.watchlist_covered}/${META.watchlist_total}`;
    const posEvCount = DATA.rows.filter((r) => r.ev.net_ev_usd > 0).length;
    const topRow = DATA.rows[0];
    $('kpiGrid').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Pre-Token Coverage</div>
        <div class="kpi-val">${META.n_board} <span style="font-size:13px;color:var(--text-dim)">/ ${META.n_total} total</span></div>
        <div class="kpi-sub">${META.n_tokened_all} tokened peers kept separate</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Watchlist Coverage</div>
        <div class="kpi-val pos">${META.watchlist_covered} / ${META.watchlist_total}</div>
        <div class="kpi-sub">Floor $${(DATA.floor_usd / 1e6).toFixed(0)}M + early sub-floor</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Positive Net EV Farms</div>
        <div class="kpi-val">${posEvCount} <span style="font-size:13px;color:var(--text-dim)">/ ${DATA.rows.length}</span></div>
        <div class="kpi-sub">After chain gas &amp; 4.5% APR opp. cost</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Rank #1 Implied FDV</div>
        <div class="kpi-val">${topRow ? fmtUsd(topRow.implied_value_usd) : '--'}</div>
        <div class="kpi-sub">${topRow ? esc(topRow.name) : '--'}</div>
      </div>
    `;

    const ma = META.model_a;
    const mb = META.model_b;
    const ens = META.ensemble;
    $('fitBar').innerHTML = `
      <div class="fit-eq">
        <b>Live Ensemble (${META.model_version}):</b>
        ${ens.weight_a.toFixed(2)}·(${ma.beta0}+${ma.beta1_log_tvl}·logTVL) +
        ${ens.weight_b.toFixed(2)}·(${mb.beta0}+${mb.beta1_log_tvl}·logTVL${mb.beta2_growth_7d >= 0 ? '+' : ''}${mb.beta2_growth_7d}·g7d${mb.beta3_log_age >= 0 ? '+' : ''}${mb.beta3_log_age}·logAge+FE)
      </div>
      <div class="fit-stats">
        <span>Fit N: <b>${META.n_tokened_fit}</b></span>
        <span>5-Fold CV R²: <b>${ens.cv_r2}</b></span>
        <span>CV MedAPE: <b>${ens.cv_medape_pct}%</b></span>
        <span>90% CI Resid: <b>[${ens.resid_q05_log10}, +${ens.resid_q95_log10}]</b></span>
      </div>
    `;
  }

  function populateFilters() {
    const cats = [...new Set(DATA.rows.map((r) => r.category).filter(Boolean))].sort();
    const chains = [...new Set(DATA.rows.flatMap((r) => r.chains))].sort();
    const catSel = $('catSelect');
    cats.forEach((c) => {
      const o = document.createElement('option');
      o.value = c;
      o.textContent = c;
      catSel.appendChild(o);
    });
    const chainSel = $('chainSelect');
    chains.forEach((c) => {
      const o = document.createElement('option');
      o.value = c;
      o.textContent = c;
      chainSel.appendChild(o);
    });
  }

  function filteredRows() {
    const q = state.search.trim().toLowerCase();
    const rows = DATA.rows.filter((r) => {
      if (state.wlOnly && !r.in_watchlist) return false;
      if (state.posEvOnly && r.ev.net_ev_usd <= 0) return false;
      if (state.category && r.category !== state.category) return false;
      if (state.chain && !r.chains.includes(state.chain)) return false;
      if (state.capital && String(r.ev.capital_usd) !== state.capital) return false;
      if (state.risk === 'clean' && r.risk_flags.length > 0) return false;
      if (state.risk === 'flagged' && r.risk_flags.length === 0) return false;
      if (q) {
        const hay = `${r.name} ${r.slug} ${r.category || ''} ${r.chains.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const keyFn = {
      rank: (r) => r.rank,
      tvl: (r) => r.tvl_usd,
      growth: (r) => r.change_7d ?? -9999,
      implied: (r) => r.implied_value_usd,
      odds: (r) => r.launch_odds_1y,
      ev: (r) => r.ev.net_ev_usd,
      age: (r) => r.age_days ?? -1,
    }[state.sortKey];

    rows.sort((a, b) => {
      const va = keyFn(a);
      const vb = keyFn(b);
      return state.sortAsc ? va - vb : vb - va;
    });
    return rows;
  }

  function renderTable() {
    const rows = filteredRows();
    $('resultCount').textContent = `Showing ${rows.length} of ${DATA.rows.length} pre-token protocols`;
    const body = $('boardBody');
    if (rows.length === 0) {
      body.innerHTML = '<tr><td colspan="9" style="text-align:center;padding:24px;color:var(--text-dim)">No protocols match active filters.</td></tr>';
      return;
    }

    const html = rows.map((r) => {
      const gClass = r.change_7d == null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      const evClass = r.ev.net_ev_usd >= 0 ? 'pos' : 'neg';
      const flagHtml = r.risk_flags.slice(0, 2).map((f) => `<span class="tag tag-flag">${esc(f.replace('TVL_DOUBLE_COUNT', '2x TVL').replace('WRAPPER_OR_BACKED', 'BACKED').replace('SMALL_CAP_LIQUIDITY', 'SMALL'))}</span>`).join('');
      const wlHtml = r.in_watchlist ? '<span class="tag tag-wl">WL</span>' : '';

      // 90% CI visual bar normalized in log10 space [5..10.5]
      const loLog = Math.log10(Math.max(r.implied_low_usd, 1e5));
      const ptLog = Math.log10(Math.max(r.implied_value_usd, 1e5));
      const hiLog = Math.log10(Math.max(r.implied_high_usd, 1e5));
      const norm = (v) => Math.max(0, Math.min(100, ((v - 5.5) / 4.5) * 100));
      const leftPct = norm(loLog).toFixed(1);
      const widthPct = Math.max(4, norm(hiLog) - norm(loLog)).toFixed(1);
      const dotPct = norm(ptLog).toFixed(1);

      return `<tr data-slug="${esc(r.slug)}">
        <td class="num">#${r.rank}</td>
        <td>
          <div class="proto-name">${esc(r.name)} ${wlHtml} ${flagHtml}</div>
          <div class="proto-slug">${esc(r.slug)}</div>
        </td>
        <td>
          <div>${esc(r.category || 'Uncategorized')}</div>
          <div><span class="tag tag-chain">${esc(r.primary_chain)}</span>${r.chains.length > 1 ? ` <span class="muted" style="font-size:10.5px">+${r.chains.length - 1}</span>` : ''}</div>
        </td>
        <td class="num">${fmtUsd(r.tvl_usd)}</td>
        <td class="num ${gClass}">${fmtPct(r.change_7d)}</td>
        <td class="num">
          <div class="ci-cell">
            <b>${fmtUsd(r.implied_value_usd)}</b>
            <div class="ci-bar"><div class="ci-fill" style="left:${leftPct}%;width:${widthPct}%"></div><div class="ci-dot" style="left:${dotPct}%"></div></div>
            <div class="ci-sub">${fmtUsd(r.implied_low_usd)} – ${fmtUsd(r.implied_high_usd)}</div>
          </div>
        </td>
        <td class="num">${(r.launch_odds_1y * 100).toFixed(1)}%</td>
        <td class="num ${evClass}">
          <b>${fmtUsd(r.ev.net_ev_usd)}</b>
          <div class="ci-sub">Cap ${fmtUsd(r.ev.capital_usd)} · ${r.ev.hold_days}d</div>
        </td>
        <td class="num">${r.age_days == null ? '--' : `${r.age_days}d`}</td>
      </tr>`;
    }).join('');
    body.innerHTML = html;
  }

  function openDetail(slug) {
    const r = DATA.rows.find((x) => x.slug === slug);
    if (!r) return;
    $('detailBadges').innerHTML = [
      `<span class="pill pill-accent">Rank #${r.rank}</span>`,
      r.in_watchlist ? '<span class="pill pill-green">Watchlist</span>' : '<span class="pill pill-muted">Sub-Floor Discovery</span>',
      ...r.risk_flags.map((f) => `<span class="pill pill-amber">${esc(f)}</span>`),
    ].join('');
    $('detailTitle').textContent = r.name;
    $('detailSub').textContent = `${r.slug} · ${r.category || 'Uncategorized'} · Chains: ${r.chains.join(', ') || 'N/A'}`;

    const peersHtml = r.comparables.map((c) => `
      <tr>
        <td>${esc(c.name)} <span class="muted">(${esc(c.symbol || '--')})</span></td>
        <td class="num">${fmtUsd(c.tvl_usd)}</td>
        <td class="num">${fmtUsd(c.mcap_usd)}</td>
        <td class="num">${c.mcap_tvl_ratio.toFixed(2)}x</td>
      </tr>
    `).join('');

    const stepsHtml = r.farm_steps.map((s) => `<li>${esc(s)}</li>`).join('');
    const evCls = r.ev.net_ev_usd >= 0 ? 'pos' : 'neg';

    $('detailBody').innerHTML = `
      <div class="panel">
        <h3>Out-of-Sample Valuation Breakdown</h3>
        <div class="stat-grid">
          <div class="stat-box"><div class="lbl">Ensemble Implied FDV</div><div class="val">${fmtUsd(r.implied_value_usd)}</div></div>
          <div class="stat-box"><div class="lbl">90% Prediction Interval</div><div class="val" style="font-size:12px">${fmtUsd(r.implied_low_usd)} – ${fmtUsd(r.implied_high_usd)}</div></div>
          <div class="stat-box"><div class="lbl">1Y Launch Odds</div><div class="val">${(r.launch_odds_1y * 100).toFixed(1)}%</div></div>
          <div class="stat-box"><div class="lbl">Model A (TVL Scale)</div><div class="val">${fmtUsd(r.model_a_usd)}</div></div>
          <div class="stat-box"><div class="lbl">Model B (Multi-Factor)</div><div class="val">${fmtUsd(r.model_b_usd)}</div></div>
          <div class="stat-box"><div class="lbl">Observed TVL / 7d Δ</div><div class="val" style="font-size:12px">${fmtUsd(r.tvl_usd)} (${fmtPct(r.change_7d)})</div></div>
        </div>
      </div>

      <div class="panel">
        <h3>Net Expected Value (EV) Economics</h3>
        <div class="stat-grid">
          <div class="stat-box"><div class="lbl">Suggested Capital</div><div class="val">${fmtUsd(r.ev.capital_usd)}</div></div>
          <div class="stat-box"><div class="lbl">Hold / Active Time</div><div class="val">${r.ev.hold_days}d · ${r.ev.active_mins}m</div></div>
          <div class="stat-box"><div class="lbl">Gross EV (8% Pool)</div><div class="val">${fmtUsd(r.ev.gross_ev_usd)}</div></div>
          <div class="stat-box"><div class="lbl">Total Gas (${esc(r.primary_chain)})</div><div class="val">-${fmtUsd(r.ev.gas_total_usd)}</div></div>
          <div class="stat-box"><div class="lbl">Opp. Cost (4.5% APR)</div><div class="val">-${fmtUsd(r.ev.opp_cost_usd)}</div></div>
          <div class="stat-box"><div class="lbl">Net Expected Value</div><div class="val ${evCls}">${fmtUsd(r.ev.net_ev_usd)}</div></div>
        </div>
      </div>

      <div class="panel">
        <h3>Costed Farm Plan (${r.farm_steps.length} Concrete Steps)</h3>
        <ol class="steps-list">${stepsHtml}</ol>
      </div>

      <div class="panel">
        <h3>Top-3 Nearest Tokened Comparables</h3>
        <table class="mini-table">
          <thead><tr><th>Protocol</th><th class="num">TVL</th><th class="num">Market Cap</th><th class="num">MCap/TVL</th></tr></thead>
          <tbody>${peersHtml}</tbody>
        </table>
      </div>
    `;
    $('drawerBackdrop').classList.remove('hidden');
    $('detailDrawer').classList.remove('hidden');
  }

  function openMethod(tab = 'calibration') {
    const ma = META.model_a;
    const mb = META.model_b;
    const ens = META.ensemble;
    if (tab === 'benchmarks') {
      $('methodTitle').textContent = 'Tokened Market Benchmarks (Excluded from Pre-Token Board)';
      const rows = (DATA.live || []).map((l) => `
        <tr>
          <td><b>${esc(l.name)}</b> <span class="muted">${esc(l.symbol || '')}</span></td>
          <td>${esc(l.category || '--')}</td>
          <td class="num">${fmtUsd(l.tvl_usd)}</td>
          <td class="num">${fmtUsd(l.mcap_usd)}</td>
          <td class="num">${l.mcap_usd && l.tvl_usd ? (l.mcap_usd / l.tvl_usd).toFixed(2) + 'x' : '--'}</td>
          <td class="num">${l.age_days == null ? '--' : `${l.age_days}d`}</td>
        </tr>
      `).join('');
      $('methodBody').innerHTML = `
        <div class="panel">
          <h3>Top ${DATA.live.length} Already-Tokened Protocols (Calibration Universe)</h3>
          <table class="mini-table">
            <thead><tr><th>Protocol</th><th>Category</th><th class="num">TVL</th><th class="num">Market Cap</th><th class="num">MCap/TVL</th><th class="num">Age</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    } else {
      $('methodTitle').textContent = 'Model Calibration & Out-of-Sample Proof';
      const feRows = Object.entries(mb.category_effects).map(([cat, val]) => {
        const w = Math.min(48, Math.abs(val) * 160);
        const left = val >= 0 ? 50 : 50 - w;
        const color = val >= 0 ? 'var(--green)' : 'var(--red)';
        return `<div class="fe-row">
          <span>${esc(cat)}</span>
          <div class="fe-track"><div class="fe-bar" style="left:${left}%;width:${w}%;background:${color}"></div></div>
          <span class="num ${val >= 0 ? 'pos' : 'neg'}">${val >= 0 ? '+' : ''}${val.toFixed(3)}</span>
        </div>`;
      }).join('');

      const survRows = META.survival_buckets.map((b) => `
        <tr>
          <td>${esc(b.label)}</td>
          <td class="num">${b.n_peers}</td>
          <td class="num">${(b.odds_1y * 100).toFixed(1)}%</td>
        </tr>
      `).join('');

      $('methodBody').innerHTML = `
        <div class="panel">
          <h3>5-Fold Out-of-Sample Cross-Validation (N = ${META.n_tokened_fit} Non-CEX Tokened Peers)</h3>
          <table class="mini-table">
            <thead><tr><th>Model</th><th class="num">Weight</th><th class="num">CV R²</th><th class="num">CV RMSE (log10)</th><th class="num">CV MedAPE</th></tr></thead>
            <tbody>
              <tr><td>Model A: log10(MCap) ~ β0 + β1·log10(TVL)</td><td class="num">${ens.weight_a.toFixed(2)}</td><td class="num">${ma.cv_r2}</td><td class="num">${ma.cv_rmse_log10}</td><td class="num">${ma.cv_medape_pct}%</td></tr>
              <tr><td>Model B: Multi-Factor + Ridge Category FE (λ=${mb.ridge_lambda})</td><td class="num">${ens.weight_b.toFixed(2)}</td><td class="num">${mb.cv_r2}</td><td class="num">${mb.cv_rmse_log10}</td><td class="num">${mb.cv_medape_pct}%</td></tr>
              <tr><td><b>Ensemble (Optimal OOS Blend)</b></td><td class="num"><b>1.00</b></td><td class="num"><b>${ens.cv_r2}</b></td><td class="num"><b>${ens.cv_rmse_log10}</b></td><td class="num"><b>${ens.cv_medape_pct}%</b></td></tr>
            </tbody>
          </table>
        </div>
        <div class="panel">
          <h3>Model B Ridge Category Fixed Effects (log10 MCap Shift)</h3>
          ${feRows}
        </div>
        <div class="panel">
          <h3>Empirical 1-Year Launch Odds by Protocol Age</h3>
          <table class="mini-table">
            <thead><tr><th>Age Bucket</th><th class="num">Tokened Peers</th><th class="num">Calibrated 1Y Odds</th></tr></thead>
            <tbody>${survRows}</tbody>
          </table>
        </div>
      `;
    }
    $('drawerBackdrop').classList.remove('hidden');
    $('methodDrawer').classList.remove('hidden');
  }

  function closeDrawers() {
    $('drawerBackdrop').classList.add('hidden');
    $('detailDrawer').classList.add('hidden');
    $('methodDrawer').classList.add('hidden');
  }

  function bindEvents() {
    $('searchInput').addEventListener('input', (e) => { state.search = e.target.value; renderTable(); });
    $('catSelect').addEventListener('change', (e) => { state.category = e.target.value; renderTable(); });
    $('chainSelect').addEventListener('change', (e) => { state.chain = e.target.value; renderTable(); });
    $('capSelect').addEventListener('change', (e) => { state.capital = e.target.value; renderTable(); });
    $('riskSelect').addEventListener('change', (e) => { state.risk = e.target.value; renderTable(); });
    $('wlToggle').addEventListener('click', (e) => {
      state.wlOnly = !state.wlOnly;
      e.currentTarget.setAttribute('aria-pressed', String(state.wlOnly));
      renderTable();
    });
    $('evToggle').addEventListener('click', (e) => {
      state.posEvOnly = !state.posEvOnly;
      e.currentTarget.setAttribute('aria-pressed', String(state.posEvOnly));
      renderTable();
    });
    $('resetFiltersBtn').addEventListener('click', () => {
      Object.assign(state, { search: '', category: '', chain: '', capital: '', risk: '', wlOnly: false, posEvOnly: false, sortKey: 'rank', sortAsc: true });
      $('searchInput').value = '';
      $('catSelect').value = '';
      $('chainSelect').value = '';
      $('capSelect').value = '';
      $('riskSelect').value = '';
      $('wlToggle').setAttribute('aria-pressed', 'false');
      $('evToggle').setAttribute('aria-pressed', 'false');
      document.querySelectorAll('.sort-btn').forEach((b) => b.classList.toggle('active', b.dataset.sort === 'rank'));
      renderTable();
    });
    document.querySelectorAll('.sort-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.sort;
        if (state.sortKey === key) state.sortAsc = !state.sortAsc;
        else { state.sortKey = key; state.sortAsc = key === 'rank'; }
        document.querySelectorAll('.sort-btn').forEach((b) => b.classList.toggle('active', b.dataset.sort === key));
        renderTable();
      });
    });
    $('boardBody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-slug]');
      if (tr) openDetail(tr.dataset.slug);
    });
    $('openMethodBtn').addEventListener('click', () => openMethod('calibration'));
    $('openBenchBtn').addEventListener('click', () => openMethod('benchmarks'));
    $('closeDetailBtn').addEventListener('click', closeDrawers);
    $('closeMethodBtn').addEventListener('click', closeDrawers);
    $('drawerBackdrop').addEventListener('click', closeDrawers);
  }

  initHeaderAndKpis();
  populateFilters();
  bindEvents();
  renderTable();
})();
