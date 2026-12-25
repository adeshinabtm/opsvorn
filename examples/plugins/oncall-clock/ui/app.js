// A UI-only plugin: the settings arrive in the panel context (window.opsvorn.context().settings).
(function () {
  'use strict';
  var DEFAULTS = { zones: ['America/New_York', 'Europe/London', 'Asia/Kolkata'], workStart: 9, workEnd: 18, hour12: false };
  var list = document.getElementById('clocks');
  var summary = document.getElementById('summary');
  var settings = DEFAULTS;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function partsIn(zone, now) {
    var f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23', weekday: 'short', timeZoneName: 'shortOffset' });
    var out = {};
    f.formatToParts(now).forEach(function (p) { out[p.type] = p.value; });
    return { hour: Number(out.hour) % 24, minute: Number(out.minute), weekday: out.weekday, offset: out.timeZoneName };
  }

  function render() {
    var now = new Date();
    var start = Number(settings.workStart);
    var end = Number(settings.workEnd);
    var awake = 0;
    var zones = Array.isArray(settings.zones) && settings.zones.length ? settings.zones : DEFAULTS.zones;
    list.textContent = '';
    zones.forEach(function (zone) {
      var li = el('li', 'clock');
      var city = el('div', 'city');
      city.appendChild(el('span', '', String(zone).split('/').pop().replace(/_/g, ' ')));
      city.appendChild(el('span', 'dot'));
      li.appendChild(city);
      var p;
      try {
        p = partsIn(zone, now);
      } catch (err) {
        li.appendChild(el('div', 'meta bad', 'Unknown time zone "' + zone + '"'));
        list.appendChild(li);
        return;
      }
      var minutes = p.hour * 60 + p.minute;
      var weekend = p.weekday === 'Sat' || p.weekday === 'Sun';
      var inHours = !weekend && minutes >= start * 60 && minutes < end * 60;
      if (inHours) {
        awake += 1;
        li.className += minutes >= end * 60 - 60 ? ' awake edge' : ' awake';
      }
      li.appendChild(el('div', 'time', new Intl.DateTimeFormat(undefined, { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: !!settings.hour12 }).format(now)));
      li.appendChild(el('div', 'meta', p.weekday + ' · ' + p.offset + (inHours ? ' · working hours' : weekend ? ' · weekend' : ' · off hours')));
      var day = el('div', 'day');
      var work = el('div', 'work');
      work.style.left = (start / 24) * 100 + '%';
      work.style.width = (Math.max(0, end - start) / 24) * 100 + '%';
      day.appendChild(work);
      var marker = el('div', 'now');
      marker.style.left = 'calc(' + (minutes / 1440) * 100 + '% - 1px)';
      day.appendChild(marker);
      li.appendChild(day);
      list.appendChild(li);
    });
    summary.textContent = awake === 0 ? 'Nobody is in working hours' : awake + ' of ' + zones.length + ' locations in working hours';
  }

  function applyContext(context) {
    var s = (context && context.settings) || {};
    settings = {
      zones: Array.isArray(s.zones) ? s.zones : DEFAULTS.zones,
      workStart: typeof s.workStart === 'number' ? s.workStart : DEFAULTS.workStart,
      workEnd: typeof s.workEnd === 'number' ? s.workEnd : DEFAULTS.workEnd,
      hour12: s.hour12 === true,
    };
    render();
  }

  render();
  window.opsvorn.context().then(applyContext, function () {});
  window.opsvorn.on('context', applyContext);
  setInterval(render, 15000);
})();
