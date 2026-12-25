// Acme Outfitters: a tiny single-page shop instrumented with the Opsvorn RUM SDK (see index.html).
// It misbehaves on purpose: the hero image is huge and has no dimensions (slow LCP, layout shift),
// search is slow and ranks results on the main thread (long tasks, poor INP), "Apply coupon"
// throws an uncaught TypeError and checkout always fails with a 500.
(() => {
  'use strict';

  const app = document.getElementById('app');
  const rum = () => window.OpsvornRum;
  // The coupon service is "down": every lookup returns null and the caller does not check it.
  const COUPONS = {};

  const load = (key, fallback) => {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback;
    } catch {
      return fallback;
    }
  };
  const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const money = (n) => `$${n.toFixed(2)}`;

  let cart = load('cart', []);
  let user = load('user', null);
  if (user) rum()?.setUser(user);

  async function api(path, init) {
    const res = await fetch(path, init);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(body.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  }
  const post = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  // ---------------------------------------------------------------- routing

  let renderId = 0;
  const stale = (id) => id !== renderId;

  function go(path) {
    history.pushState(null, '', path);
    render();
  }

  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-link]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    if (a.getAttribute('href') !== location.pathname + location.search) go(a.getAttribute('href'));
  });
  window.addEventListener('popstate', () => render());

  const ROUTES = [
    [/^\/$/, home],
    [/^\/products\/(\d+)$/, product],
    [/^\/search$/, search],
    [/^\/cart$/, cartPage],
    [/^\/account$/, account],
  ];

  function render() {
    const id = ++renderId;
    window.scrollTo(0, 0);
    updateNav();
    for (const [re, page] of ROUTES) {
      const m = location.pathname.match(re);
      if (m) return page(id, ...m.slice(1));
    }
    app.innerHTML = `<section class="empty"><h1>Page not found</h1><a class="btn primary" href="/" data-link>Back to the shop</a></section>`;
  }

  function updateNav() {
    document.getElementById('cart-count').textContent = String(cart.length);
    document.getElementById('account-link').textContent = user ? user.name.split(' ')[0] : 'Sign in';
    for (const a of document.querySelectorAll('header nav a')) {
      const href = a.getAttribute('href');
      a.classList.toggle('active', href === '/' ? location.pathname === '/' : location.pathname.startsWith(href));
    }
  }

  // ---------------------------------------------------------------- pages

  const card = (p) => `
    <a class="card" href="/products/${p.id}" data-link>
      <img src="/img/p/${p.id}.svg" alt="" width="320" height="220" />
      <span class="name">${esc(p.name)}</span>
      <span class="price">${money(p.price)}</span>
    </a>`;
  const grid = (products) => `<div class="grid">${products.map(card).join('')}</div>`;
  const skeleton = (n) => `<div class="grid">${'<div class="card skeleton"></div>'.repeat(n)}</div>`;

  async function home(id) {
    // No width/height on purpose: the content below jumps when the image arrives.
    app.innerHTML = `
      <section class="hero">
        <img src="/img/hero.bmp" alt="A mountain ridge at sunrise" />
        <div class="hero-copy">
          <h1>Summer trail sale</h1>
          <p>Up to 30% off packs, tents and trail runners.</p>
          <a class="btn primary" href="/search?q=trail" data-link>Shop the sale</a>
        </div>
      </section>
      <h2>Featured gear</h2>
      <div id="featured">${skeleton(4)}</div>`;
    const { products } = await api('/api/products');
    if (!stale(id)) document.getElementById('featured').innerHTML = grid(products);
  }

  async function product(id, productId) {
    app.innerHTML = `<p class="muted">Loading…</p>`;
    let p;
    try {
      p = await api(`/api/products/${productId}`);
    } catch {
      if (!stale(id)) app.innerHTML = `<section class="empty"><h1>Product not found</h1><a class="btn primary" href="/" data-link>Back to the shop</a></section>`;
      return;
    }
    if (stale(id)) return;
    app.innerHTML = `
      <article class="product">
        <img src="/img/p/${p.id}.svg" alt="${esc(p.name)}" width="480" height="330" />
        <div>
          <p class="muted">${esc(p.category)}</p>
          <h1>${esc(p.name)}</h1>
          <p class="price big">${money(p.price)}</p>
          <p>${esc(p.description)}</p>
          <button class="btn primary" id="add-to-cart" type="button">Add to cart</button>
          <p class="note" role="status"></p>
        </div>
      </article>`;
    app.querySelector('#add-to-cart').addEventListener('click', async () => {
      const note = app.querySelector('.note');
      await post('/api/cart', { productId: p.id, quantity: 1 });
      cart = [...cart, { id: p.id, name: p.name, price: p.price }];
      save('cart', cart);
      updateNav();
      rum()?.addAction('add_to_cart', { product: p.id, price: p.price });
      note.textContent = `${p.name} is in your cart.`;
    });
  }

  // Deliberately expensive "relevance ranking" on the main thread.
  function rank(results, q) {
    const until = performance.now() + 180 + Math.random() * 160;
    let x = 0;
    while (performance.now() < until) x += Math.sqrt(x + 1);
    const words = q.toLowerCase().split(/\s+/);
    const score = (p) => words.filter((w) => p.name.toLowerCase().includes(w)).length;
    return results.slice().sort((a, b) => score(b) - score(a) || a.price - b.price);
  }

  async function search(id) {
    const q = new URLSearchParams(location.search).get('q') || '';
    app.innerHTML = `
      <h1>Search</h1>
      <form class="search" role="search">
        <label for="q" class="sr-only">Search products</label>
        <input id="q" name="q" value="${esc(q)}" placeholder="Tents, packs, trail runners…" autocomplete="off" />
        <button class="btn primary" type="submit">Search</button>
      </form>
      <div id="results">${q ? `<p class="muted">Searching for “${esc(q)}”…</p>` : ''}</div>`;
    app.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const value = app.querySelector('#q').value.trim();
      rum()?.addAction('search', { query: value });
      go(`/search?q=${encodeURIComponent(value)}`);
    });
    if (!q) return;
    const { results } = await api(`/api/search?q=${encodeURIComponent(q)}`);
    if (stale(id)) return;
    const ranked = rank(results, q);
    document.getElementById('results').innerHTML = ranked.length ? grid(ranked) : `<p class="muted">Nothing matches “${esc(q)}”.</p>`;
  }

  function cartPage() {
    if (!cart.length) {
      app.innerHTML = `<section class="empty"><h1>Your cart is empty</h1><a class="btn primary" href="/" data-link>Browse gear</a></section>`;
      return;
    }
    const total = cart.reduce((sum, line) => sum + line.price, 0);
    app.innerHTML = `
      <h1>Your cart</h1>
      <ul class="lines">
        ${cart.map((line) => `<li><span>${esc(line.name)}</span><span class="price">${money(line.price)}</span></li>`).join('')}
      </ul>
      <div class="coupon">
        <label for="coupon">Coupon code</label>
        <input id="coupon" value="SUMMER30" />
        <button class="btn" id="apply-coupon" type="button">Apply coupon</button>
      </div>
      <p class="total">Total <strong id="total">${money(total)}</strong></p>
      <button class="btn primary" id="checkout" type="button">Checkout</button>
      <p class="note error" role="alert"></p>`;

    app.querySelector('#apply-coupon').addEventListener('click', () => {
      const coupon = COUPONS[app.querySelector('#coupon').value.trim().toLowerCase()] ?? null;
      document.getElementById('total').textContent = money(total * (1 - coupon.percent / 100));
    });

    app.querySelector('#checkout').addEventListener('click', async () => {
      const note = app.querySelector('.note');
      note.textContent = 'Placing your order…';
      try {
        await post('/api/checkout', { items: cart.map((line) => line.id) });
        note.textContent = 'Order placed!';
      } catch (err) {
        console.error('Checkout failed:', err.message);
        note.textContent = 'Payment failed. Please try again.';
      }
    });
  }

  function account() {
    if (user) {
      app.innerHTML = `
        <h1>Hi ${esc(user.name.split(' ')[0])}</h1>
        <p class="muted">Signed in as ${esc(user.email)}</p>
        <button class="btn" id="sign-out" type="button">Sign out</button>`;
      app.querySelector('#sign-out').addEventListener('click', () => {
        user = null;
        localStorage.removeItem('user');
        rum()?.clearUser();
        account();
        updateNav();
      });
      return;
    }
    app.innerHTML = `
      <h1>Sign in</h1>
      <form class="form" id="sign-in">
        <label>Name <input name="name" value="Ada Lovelace" required /></label>
        <label>Email <input name="email" type="email" value="ada@example.com" required /></label>
        <button class="btn primary" type="submit">Sign in</button>
      </form>`;
    app.querySelector('#sign-in').addEventListener('submit', (e) => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      const email = String(data.get('email')).trim().toLowerCase();
      user = { id: `u_${email.replace(/[^a-z0-9]/g, '').slice(0, 24)}`, name: String(data.get('name')).trim(), email };
      save('user', user);
      rum()?.setUser(user);
      rum()?.addAction('sign_in');
      account();
      updateNav();
    });
  }

  render();
})();
