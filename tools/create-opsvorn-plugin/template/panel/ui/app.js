// The panel runs in a sandboxed iframe; window.opsvorn (the bridge) is its only connection to Opsvorn.
(function () {
  'use strict';
  var tbody = document.querySelector('#table tbody');

  function showError(err) {
    var el = document.getElementById('error');
    el.textContent = err && err.message ? err.message : String(err);
    el.hidden = false;
  }

  function load() {
    window.opsvorn
      .context()
      .then(function (ctx) {
        // Non-secret plugin settings, where the panel is shown and the dashboard's time range.
        document.getElementById('greeting').textContent = ctx.settings.greeting || 'Hello';
        document.getElementById('where').textContent = 'Shown to ' + ctx.user.name + ' on the ' + ctx.placement + ' page, ' + ctx.range.from + ' → ' + ctx.range.to;
        return window.opsvorn.query('visits', {}, ctx.range);
      })
      .then(function (result) {
        tbody.textContent = '';
        result.rows.forEach(function (row) {
          var tr = document.createElement('tr');
          row.forEach(function (cell) {
            var td = document.createElement('td');
            td.textContent = String(cell);
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        });
        document.getElementById('table').hidden = false;
      })
      .catch(showError);
  }

  document.getElementById('docs').addEventListener('click', function () {
    // The frame cannot open windows itself; the host opens http(s) links in a new tab.
    window.opsvorn.open('https://example.com/docs').catch(showError);
  });
  // Called once Opsvorn has sent the context, then again whenever the dashboard's time range changes.
  window.opsvorn.on('context', load);
})();
