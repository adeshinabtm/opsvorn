// Runs inside a sandboxed iframe: no network, no cookies. Data comes from this plugin's "releases"
// data source through window.opsvorn (injected by Opsvorn before this script).
(function () {
  'use strict';
  var timeline = document.getElementById('timeline');
  var summary = document.getElementById('summary');
  var empty = document.getElementById('empty');
  var error = document.getElementById('error');
  var picker = document.getElementById('service');
  var services = [];

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function ago(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 90) return 'just now';
    if (s < 5400) return Math.round(s / 60) + ' min ago';
    if (s < 129600) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' days ago';
  }

  function render(table) {
    var col = {};
    table.columns.forEach(function (c, i) { col[c.name] = i; });
    timeline.textContent = '';
    table.rows.forEach(function (r) {
      var li = el('li', r[col.source] === 'github' ? 'github' : '');
      var row = el('div', 'row');
      row.appendChild(el('span', 'service', r[col.service]));
      row.appendChild(el('span', 'version', r[col.version]));
      var meta = el('span', 'meta', ago(r[col.time]) + (r[col.author] ? ' · ' + r[col.author] : ''));
      meta.title = new Date(r[col.time]).toLocaleString();
      row.appendChild(meta);
      if (r[col.url] && /^https?:\/\//.test(r[col.url])) {
        var link = el('a', 'meta', 'details ↗');
        var url = r[col.url];
        link.href = url;
        // Sandboxed frames cannot open windows; Opsvorn opens the link in a new tab.
        link.addEventListener('click', function (ev) {
          ev.preventDefault();
          window.opsvorn.open(url);
        });
        row.appendChild(link);
      }
      li.appendChild(row);
      if (r[col.notes]) li.appendChild(el('p', 'notes', r[col.notes]));
      timeline.appendChild(li);
      if (services.indexOf(r[col.service]) === -1) {
        services.push(r[col.service]);
        picker.appendChild(new Option(r[col.service], r[col.service]));
      }
    });
    var n = table.rows.length;
    summary.textContent = n ? n + (n === 1 ? ' release' : ' releases') + (picker.value ? ' of ' + picker.value : ' across ' + services.length + (services.length === 1 ? ' service' : ' services')) : 'Nothing shipped yet';
    empty.hidden = n > 0;
  }

  function load() {
    error.hidden = true;
    window.opsvorn
      .query('releases', { service: picker.value, limit: 30 })
      .then(render)
      .catch(function (err) {
        error.textContent = err.message;
        error.hidden = false;
        summary.textContent = '';
      });
  }

  picker.addEventListener('change', load);
  window.opsvorn.on('context', load);
  load();
})();
