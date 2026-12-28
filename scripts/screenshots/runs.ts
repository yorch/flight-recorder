// The showcase runs behind docs/screenshots. The model side is a script (the stub provider), so the
// pictures can be retaken without an API key; the browser, recording, assertions and verdicts are real.

export interface ShowcaseRun {
  title: string;
  instructions: string;
  start_url: string;
  allowed_hosts: string[];
  credentials?: { name: string; input_types: string[] }[];
  stub_script: { turns: unknown[] } & Record<string, unknown>;
}

const APP = 'http://app.test';
const PAUSE_MS = 900; // a model takes a moment to answer; so does this one

type Action = Record<string, unknown>;
const turns = (actions: Action[]) => actions.map((action) => ({ action, sleep_ms: PAUSE_MS }));
const click = (plan_step: string, label: string, name: string, role = 'button'): Action => ({
  kind: 'click',
  label,
  plan_step,
  ref_for: { role, name },
});
const type = (plan_step: string, label: string, name: string, text: string): Action => ({
  kind: 'type',
  label,
  plan_step,
  ref_for: { role: 'textbox', name },
  text,
  mode: 'replace',
});
const stepDone = (plan_step: string, label: string, notes: string): Action => ({
  kind: 'step_done',
  label,
  plan_step,
  status: 'PASSED',
  notes,
});

const orderMug: Action[] = [
  click('p1', 'Add the mug to the cart', 'Add BlogHub mug to cart'),
  stepDone('p1', 'Mug in the cart', 'the cart lists one BlogHub mug'),
  click('p2', 'Go to checkout', 'Checkout', 'link'),
  type('p2', 'Enter the name', 'Full name', 'Sam Rivers'),
  type('p2', 'Enter the email', 'Email', 'sam@example.test'),
  type('p2', 'Enter the address', 'Shipping address', '12 Harbour Street'),
  click('p2', 'Place the order', 'Place order'),
];
const orderSteps = [
  { id: 'p1', intent: 'Add the BlogHub mug to the cart', expected: 'the cart lists the mug' },
  { id: 'p2', intent: 'Check out with the shipping details', expected: 'an order confirmation is shown' },
];

const met = (id: string, evidence: string) => ({ id, status: 'MET', evidence, screenshots: ['final.png'] });

export const checkout: ShowcaseRun = {
  title: 'Store checkout',
  instructions: 'Add the BlogHub mug to the cart, check out as Sam Rivers and confirm that the order appears on the dashboard.',
  start_url: `${APP}/store`,
  allowed_hosts: ['app.test:80'],
  stub_script: {
    plan: {
      title: 'Store checkout',
      steps: [...orderSteps, { id: 'p3', intent: 'Open the dashboard', expected: 'the order is listed under Recent orders' }],
      criteria: [
        { id: 'c1', description: 'The shop confirms the order' },
        { id: 'c2', description: 'The dashboard lists the order with its total of $14.00' },
      ],
    },
    evaluation: {
      criteria: [
        met('c1', 'The browser reached the order confirmation page.'),
        met('c2', 'Recent orders lists BH-00001 with a total of $14.00.'),
      ],
      issues: [],
      conclusions: 'The mug was ordered, the shop confirmed the order and the dashboard lists it with the right total.',
    },
    turns: turns([
      ...orderMug,
      { kind: 'assert_url', label: 'Order confirmed', plan_step: 'p2', criterion: 'c1', matches: '^http://app\\.test/orders/BH-' },
      stepDone('p2', 'Order placed', 'the confirmation page shows the order number'),
      click('p3', 'Open the dashboard', 'Dashboard', 'link'),
      {
        kind: 'assert_text',
        label: 'Order listed at $14.00',
        plan_step: 'p3',
        criterion: 'c2',
        role: 'region',
        name: 'Recent orders',
        contains: '$14.00',
      },
      stepDone('p3', 'Order found', 'Recent orders shows the order'),
      { kind: 'done', status: 'PASSED', summary: 'Ordered the BlogHub mug and found the order on the dashboard.' },
    ]),
  },
};

/** The shop has no such discount, so this run fails for a real reason. */
export const discount: ShowcaseRun = {
  title: 'Member discount',
  instructions: 'Order the BlogHub mug and confirm that the dashboard shows the member price of $12.00.',
  start_url: `${APP}/store`,
  allowed_hosts: ['app.test:80'],
  stub_script: {
    plan: {
      title: 'Member discount',
      steps: [...orderSteps, { id: 'p3', intent: 'Open the dashboard', expected: 'the order shows the member price' }],
      criteria: [
        { id: 'c1', description: 'The shop confirms the order' },
        { id: 'c2', description: 'The dashboard lists the order at the member price of $12.00' },
      ],
    },
    evaluation: {
      criteria: [
        met('c1', 'The browser reached the order confirmation page.'),
        {
          id: 'c2',
          status: 'NOT_MET',
          evidence: 'Recent orders lists the order at $14.00, the full price.',
          screenshots: ['final.png'],
        },
      ],
      issues: [
        {
          severity: 'high',
          title: 'Member price not applied',
          description: 'The order total is $14.00 instead of $12.00.',
          plan_step: 'p3',
          screenshot: null,
        },
      ],
      conclusions: 'The order went through, but at the full price of $14.00. The member price of $12.00 was never applied.',
    },
    turns: turns([
      ...orderMug,
      { kind: 'assert_url', label: 'Order confirmed', plan_step: 'p2', criterion: 'c1', matches: '^http://app\\.test/orders/BH-' },
      stepDone('p2', 'Order placed', 'the confirmation page shows the order number'),
      click('p3', 'Open the dashboard', 'Dashboard', 'link'),
      {
        kind: 'assert_text',
        label: 'Order listed at $12.00',
        plan_step: 'p3',
        criterion: 'c2',
        role: 'region',
        name: 'Recent orders',
        contains: '$12.00',
      },
      { kind: 'done', status: 'FAILED', summary: 'The order is listed at $14.00; the member price of $12.00 was not applied.' },
    ]),
  },
};

/** Loops until it is cancelled, for the board. */
export const cancelled: ShowcaseRun = {
  title: 'Store browse soak',
  instructions: 'Keep checking that the store page stays open until the run is stopped.',
  start_url: `${APP}/store`,
  allowed_hosts: ['app.test:80'],
  stub_script: {
    plan: {
      title: 'Store browse soak',
      steps: [{ id: 'p1', intent: 'Keep the store open', expected: 'the store page stays reachable' }],
      criteria: [{ id: 'c1', description: 'The store page stays open' }],
    },
    turns: Array.from({ length: 30 }, () => ({
      action: { kind: 'assert_url', label: 'Store still open', plan_step: 'p1', criterion: 'c1', matches: '/store$' },
      sleep_ms: 3000,
    })),
  },
};
