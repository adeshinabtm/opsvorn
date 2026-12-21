// The template gallery: ready-made bots to start from, plus small builders for step lists.
import type { RpaDefinition, RpaSelector, RpaStep, RpaStepType, RpaTarget, RpaTemplate } from './rpa';

export const sel = {
  role: (role: string, name = '', exact = false): RpaSelector => ({ by: 'role', role, value: name, ...(exact ? { exact } : {}) }),
  label: (value: string): RpaSelector => ({ by: 'label', value }),
  text: (value: string, exact = false): RpaSelector => ({ by: 'text', value, ...(exact ? { exact } : {}) }),
  placeholder: (value: string): RpaSelector => ({ by: 'placeholder', value }),
  testid: (value: string): RpaSelector => ({ by: 'testid', value }),
  css: (value: string): RpaSelector => ({ by: 'css', value }),
};

export function target(description: string, ...selectors: RpaSelector[]): RpaTarget {
  return { description, selectors };
}

/** A step; blocks are given as a separate argument so step lists read top-down. */
export function step(id: string, type: RpaStepType, args: Record<string, unknown> = {}, extra: Partial<Omit<RpaStep, 'id' | 'type' | 'args'>> = {}): RpaStep {
  return { id, type, args, ...extra };
}

const def = (d: Partial<RpaDefinition> & Pick<RpaDefinition, 'steps'>): RpaDefinition => ({ inputs: [], outputs: [], ...d });

const loginGroup = (vault: string, urlExpr: string): RpaStep =>
  step('login', 'group', {}, {
    label: 'Sign in to the portal',
    blocks: {
      body: [
        step('login-open', 'goto', { url: `${urlExpr}/login`, waitUntil: 'load' }),
        step('login-user', 'fill', { target: target('Username', sel.label('Username'), sel.placeholder('Username'), sel.css('input[name=username]')), value: `{{ vault.${vault}.username }}` }),
        step('login-pass', 'fill', { target: target('Password', sel.label('Password'), sel.css('input[type=password]')), value: `{{ vault.${vault}.password }}` }),
        step('login-submit', 'click', { target: target('Sign in button', sel.role('button', 'Sign in'), sel.text('Sign in'), sel.css('button[type=submit]')) }),
        step('login-check', 'waitFor', { mode: 'element', target: target('Signed-in menu', sel.role('button', 'Sign out'), sel.text('Sign out')) }),
      ],
    },
  });

export const RPA_TEMPLATES: RpaTemplate[] = [
  {
    id: 'monthly-invoice',
    name: 'Download a monthly invoice',
    description: 'Signs in to a vendor portal, opens the billing page, downloads last month\u2019s invoice PDF and posts it to a channel.',
    category: 'Finance',
    icon: 'receipt',
    settings: { screenshots: 'steps', retry: { maxAttempts: 3, backoffSec: 300 } },
    schedule: { cron: '0 7 2 * *', timezone: 'UTC' },
    definition: def({
      inputs: [
        { name: 'portalUrl', label: 'Portal URL', type: 'string', required: true, default: 'https://billing.vendor.example' },
        { name: 'month', label: 'Month (yyyy-mm)', type: 'string', default: '', description: 'Defaults to last month.' },
      ],
      outputs: [{ name: 'invoice', description: 'File name of the downloaded invoice' }, { name: 'amount', description: 'Invoice total' }],
      steps: [
        step('month', 'set', { var: 'month', value: "inputs.month || formatDate(addMonths(now(), -1), 'yyyy-LL')" }),
        loginGroup('vendor_portal', '{{ inputs.portalUrl }}'),
        step('billing', 'click', { target: target('Billing link', sel.role('link', 'Billing'), sel.text('Billing')) }),
        step('row', 'waitFor', { mode: 'text', text: '{{ month }}' }),
        step('amount', 'extract', { target: target('Invoice amount', sel.testid('invoice-{{ month }}-amount'), sel.css('tr[data-month="{{ month }}"] .amount')), what: 'text', var: 'amountText' }),
        step('download', 'download', { target: target('Download PDF', sel.testid('invoice-{{ month }}-pdf'), sel.css('tr[data-month="{{ month }}"] a.pdf')), saveAs: 'invoice-{{ month }}.pdf', var: 'invoiceFile' }),
        step('out-file', 'output', { name: 'invoice', value: 'invoiceFile' }),
        step('out-amount', 'output', { name: 'amount', value: 'number(amountText)' }),
        step('metric', 'metric', { name: 'vendor.invoice.amount', value: 'number(amountText)', kind: 'gauge', tags: { vendor: 'vendor_portal' } }),
      ],
    }),
  },
  {
    id: 'reconcile-orders',
    name: 'Reconcile order counts',
    description: 'Compares today\u2019s order count in the storefront with the admin report and alerts a channel when they drift apart.',
    category: 'Operations',
    icon: 'scale',
    schedule: { cron: '*/30 * * * *', timezone: 'UTC', businessHours: { days: [1, 2, 3, 4, 5], start: '08:00', end: '20:00' } },
    definition: def({
      inputs: [
        { name: 'storefrontUrl', label: 'Storefront orders API', type: 'string', required: true, default: 'https://shop.example/api/orders/today' },
        { name: 'adminUrl', label: 'Admin report URL', type: 'string', required: true, default: 'https://admin.example/reports/orders' },
        { name: 'tolerance', label: 'Allowed difference', type: 'number', default: 0 },
      ],
      outputs: [{ name: 'storefront' }, { name: 'admin' }, { name: 'difference' }],
      steps: [
        step('api', 'http', { method: 'GET', url: '{{ inputs.storefrontUrl }}', extract: { storefront: '$.count' }, failOnError: true, var: 'storefrontResponse' }),
        step('open-report', 'goto', { url: '{{ inputs.adminUrl }}', waitUntil: 'load' }),
        step('admin-count', 'extract', { target: target('Orders today', sel.testid('orders-today'), sel.css('#orders-today')), what: 'text', var: 'adminText' }),
        step('diff', 'set', { var: 'difference', value: 'abs(number(storefront) - number(adminText))' }),
        step('out-1', 'output', { name: 'storefront', value: 'number(storefront)' }),
        step('out-2', 'output', { name: 'admin', value: 'number(adminText)' }),
        step('out-3', 'output', { name: 'difference', value: 'difference' }),
        step('metric', 'metric', { name: 'orders.reconcile.difference', value: 'difference', kind: 'gauge' }),
        step('check', 'if', { condition: 'difference > number(inputs.tolerance)' }, {
          label: 'Counts drifted?',
          blocks: {
            then: [step('fail', 'stop', { status: 'failed', message: 'Storefront has {{ storefront }} orders but the admin report shows {{ adminText }}' })],
            else: [step('ok', 'log', { message: 'Counts match ({{ storefront }})', level: 'info' })],
          },
        }),
      ],
    }),
  },
  {
    id: 'competitor-price',
    name: 'Check a competitor\u2019s price',
    description: 'Reads the price of a product on a competitor page, records it as a metric and notifies when it undercuts yours.',
    category: 'Sales',
    icon: 'tag',
    schedule: { cron: '0 */6 * * *', timezone: 'UTC' },
    definition: def({
      inputs: [
        { name: 'productUrl', label: 'Competitor product page', type: 'string', required: true, default: 'https://competitor.example/p/widget' },
        { name: 'ourPrice', label: 'Our price', type: 'number', required: true, default: 49 },
      ],
      outputs: [{ name: 'price' }],
      steps: [
        step('open', 'goto', { url: '{{ inputs.productUrl }}', waitUntil: 'domcontentloaded' }),
        step('price-text', 'extract', { target: target('Price', sel.testid('price'), sel.css('[itemprop=price]'), sel.css('.price')), what: 'text', var: 'priceText' }),
        step('price', 'set', { var: 'price', value: 'number(priceText)' }),
        step('out', 'output', { name: 'price', value: 'price' }),
        step('metric', 'metric', { name: 'competitor.price', value: 'price', kind: 'gauge', tags: { product: '{{ inputs.productUrl }}' } }),
        step('cheaper', 'if', { condition: 'price < number(inputs.ourPrice)' }, {
          label: 'Undercut?',
          blocks: { then: [step('event', 'event', { title: 'Competitor undercuts us: {{ price }} vs {{ inputs.ourPrice }}', alertType: 'warning' })], else: [] },
        }),
      ],
    }),
  },
  {
    id: 'renew-certificate',
    name: 'Renew a certificate in a vendor portal',
    description: 'Finds a certificate that is about to expire in a CA portal, asks for approval, renews it and downloads the new certificate.',
    category: 'Security',
    icon: 'shield',
    settings: { screenshots: 'steps' },
    definition: def({
      inputs: [
        { name: 'portalUrl', label: 'CA portal URL', type: 'string', required: true, default: 'https://ca.vendor.example' },
        { name: 'commonName', label: 'Certificate common name', type: 'string', required: true, default: 'www.example.com' },
      ],
      outputs: [{ name: 'certificate' }],
      steps: [
        loginGroup('ca_portal', '{{ inputs.portalUrl }}'),
        step('open', 'click', { target: target('Certificates', sel.role('link', 'Certificates'), sel.text('Certificates')) }),
        step('expiry', 'extract', { target: target('Expiry date', sel.css('tr[data-cn="{{ inputs.commonName }}"] .expires')), what: 'text', var: 'expires' }),
        step('approve', 'approval', { title: 'Renew {{ inputs.commonName }} (expires {{ expires }})?', message: 'The bot will order a renewal in the CA portal.', data: '{ commonName: inputs.commonName, expires: expires }', timeoutMinutes: 240, onTimeout: 'fail', resumeFrom: 'login', var: 'approval' }),
        step('renew', 'click', { target: target('Renew', sel.css('tr[data-cn="{{ inputs.commonName }}"] button.renew'), sel.role('button', 'Renew')) }),
        step('confirm', 'dialog', { action: 'accept' }),
        step('download', 'download', { target: target('Download certificate', sel.role('link', 'Download certificate'), sel.text('Download certificate')), var: 'certFile' }),
        step('out', 'output', { name: 'certificate', value: 'certFile' }),
      ],
    }),
  },
  {
    id: 'form-from-dataset',
    name: 'Fill a form for every dataset row',
    description: 'Submits a web form once per dataset row and records the confirmation number back into the dataset.',
    category: 'Operations',
    icon: 'table',
    definition: def({
      inputs: [{ name: 'formUrl', label: 'Form URL', type: 'string', required: true, default: 'https://intranet.example/requests/new' }],
      steps: [
        step('rows', 'loop', { source: 'dataset', dataset: '', as: 'row', max: 500 }, {
          label: 'For every row',
          blocks: {
            body: [
              step('open', 'goto', { url: '{{ inputs.formUrl }}' }),
              step('name', 'fill', { target: target('Name', sel.label('Name')), value: '{{ row.name }}' }),
              step('email', 'fill', { target: target('Email', sel.label('Email')), value: '{{ row.email }}' }),
              step('submit', 'click', { target: target('Submit', sel.role('button', 'Submit')) }),
              step('confirmation', 'extract', { target: target('Confirmation number', sel.testid('confirmation')), what: 'text', var: 'confirmation' }),
            ],
          },
        }),
      ],
    }),
  },
  {
    id: 'alert-remediation',
    name: 'Restart a stuck worker when an alert fires',
    description: 'Runs on an alert: signs in to an admin console, restarts the worker named in the alert and posts what it did.',
    category: 'Remediation',
    icon: 'siren',
    definition: def({
      inputs: [
        { name: 'consoleUrl', label: 'Admin console URL', type: 'string', required: true, default: 'https://admin.example' },
        { name: 'alertSummary', label: 'Alert summary', type: 'string', default: '' },
        { name: 'worker', label: 'Worker', type: 'string', default: 'queue-worker-1' },
      ],
      steps: [
        loginGroup('admin_console', '{{ inputs.consoleUrl }}'),
        step('workers', 'click', { target: target('Workers', sel.role('link', 'Workers'), sel.text('Workers')) }),
        step('restart', 'click', { target: target('Restart', sel.css('tr[data-worker="{{ inputs.worker }}"] button.restart'), sel.role('button', 'Restart {{ inputs.worker }}')) }),
        step('confirm', 'waitFor', { mode: 'text', text: 'restarted' }),
        step('log', 'log', { message: 'Restarted {{ inputs.worker }} after: {{ inputs.alertSummary }}' }),
      ],
    }),
  },
  {
    id: 'api-sync',
    name: 'Sync open orders between two APIs',
    description: 'An API-only bot (no browser, starts instantly): pages through one API and posts each new order to another.',
    category: 'Integration',
    icon: 'plug',
    schedule: { cron: '*/15 * * * *', timezone: 'UTC' },
    definition: def({
      inputs: [
        { name: 'sourceUrl', label: 'Source API', type: 'string', required: true, default: 'https://source.example/api/orders?status=open' },
        { name: 'targetUrl', label: 'Target API', type: 'string', required: true, default: 'https://target.example/api/orders' },
      ],
      outputs: [{ name: 'synced' }],
      steps: [
        step('fetch', 'http', { method: 'GET', url: '{{ inputs.sourceUrl }}', var: 'source' }),
        step('each', 'loop', { source: 'list', items: 'source.body.orders', as: 'order', max: 1000 }, {
          blocks: {
            body: [
              step('post', 'try', { retries: 2, backoffMs: 500, factor: 2 }, {
                blocks: {
                  body: [step('send', 'http', { method: 'POST', url: '{{ inputs.targetUrl }}', headers: { 'content-type': 'application/json' }, body: '{{ toJson(order) }}' })],
                  catch: [step('skip', 'log', { message: 'Could not sync {{ order.id }}: {{ error }}', level: 'warn' })],
                },
              }),
            ],
          },
        }),
        step('out', 'output', { name: 'synced', value: 'len(source.body.orders)' }),
      ],
    }),
  },
];
