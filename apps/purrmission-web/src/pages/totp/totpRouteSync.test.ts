import assert from 'node:assert/strict';
import { register } from 'node:module';
import { after, before, describe, it } from 'node:test';
import { createApiClient } from '../../api/client.js';
import type { PersonalTOTPMetadataDTO, ResourceTotpStateDTO } from '../../api/vault.api.js';
import type { AuthContextValue } from '../../auth/AuthContext.js';
import type {
  AuthoritySource,
  Capability,
  CapabilityDecisionDTO,
  ExactCapabilitySummaryDTO,
  ReasonCode,
} from '../../api/types.js';

interface HookEffect {
  deps: readonly unknown[] | undefined;
  effect: () => void | (() => void);
  cleanup: (() => void) | undefined;
}

interface ComponentInstance {
  hooks: unknown[];
  effects: Map<number, HookEffect>;
  pendingEffects: number[];
  hookCursor: number;
  dirty: boolean;
}

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

interface TotpTestHarness {
  current: ComponentInstance | null;
  params: Record<string, string>;
  auth: AuthContextValue;
  toast: {
    notify: (input: { message: string }) => string;
    dismiss: (id: string) => void;
    clearAll: () => void;
  };
  viewTransition: {
    navigateWithTransition: (to: string) => Promise<void>;
  };
}

declare global {
  var __totpTestHarness: TotpTestHarness | undefined;
}

function getHarness(): TotpTestHarness {
  if (!globalThis.__totpTestHarness) {
    throw new Error('Test harness not initialized');
  }
  return globalThis.__totpTestHarness;
}

const LOADER_SOURCE = `
const REACT_MODULE = \`
const inst = () => {
  const cur = globalThis.__totpTestHarness?.current;
  if (!cur) throw new Error('Hook called outside render');
  return cur;
};
const depsChanged = (a, b) =>
  !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
export const Fragment = Symbol.for('react.fragment');
export const createElement = (type, props, ...children) => ({
  type,
  props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
});
export const createContext = (defaultValue) => ({ _defaultValue: defaultValue });
export const useContext = (ctx) => ctx?._defaultValue;
export const useId = () => 'totp-test-id';
export function useState(initial) {
  const c = inst();
  const idx = c.hookCursor++;
  if (!(idx in c.hooks)) c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  const setState = (update) => {
    const next = typeof update === 'function' ? update(c.hooks[idx]) : update;
    if (!Object.is(c.hooks[idx], next)) { c.hooks[idx] = next; c.dirty = true; }
  };
  return [c.hooks[idx], setState];
}
export function useReducer(reducer, initialArg, init) {
  const c = inst();
  const idx = c.hookCursor++;
  if (!(idx in c.hooks)) {
    const slot = { value: init ? init(initialArg) : initialArg, dispatch: null };
    slot.dispatch = (action) => {
      const next = reducer(slot.value, action);
      if (!Object.is(slot.value, next)) { slot.value = next; c.dirty = true; }
    };
    c.hooks[idx] = slot;
  }
  return [c.hooks[idx].value, c.hooks[idx].dispatch];
}
export function useCallback(fn, deps) {
  const c = inst();
  const idx = c.hookCursor++;
  if (!c.hooks[idx] || depsChanged(c.hooks[idx].deps, deps)) c.hooks[idx] = { fn, deps };
  return c.hooks[idx].fn;
}
export function useMemo(factory, deps) {
  const c = inst();
  const idx = c.hookCursor++;
  if (!c.hooks[idx] || depsChanged(c.hooks[idx].deps, deps)) c.hooks[idx] = { value: factory(), deps };
  return c.hooks[idx].value;
}
export function useRef(initial) {
  const c = inst();
  const idx = c.hookCursor++;
  if (!(idx in c.hooks)) c.hooks[idx] = { current: initial };
  return c.hooks[idx];
}
export function useEffect(effect, deps) {
  const c = inst();
  const idx = c.hookCursor++;
  const prev = c.effects.get(idx);
  if (!prev || depsChanged(prev.deps, deps)) {
    c.effects.set(idx, { deps, effect, cleanup: prev?.cleanup });
    c.pendingEffects.push(idx);
  }
}
\`;

const VIRTUAL = {
  'totp-test:css': 'export default new Proxy({}, { get: (_, prop) => String(prop) });',
  'totp-test:react': REACT_MODULE,
  'totp-test:react-router':
    'export const useParams = () => globalThis.__totpTestHarness.params;' +
    'export const useNavigate = () => () => {};' +
    'export const Link = (props) => props;',
  'totp-test:auth': 'export const useAuth = () => globalThis.__totpTestHarness.auth;',
  'totp-test:toast': 'export const useToast = () => globalThis.__totpTestHarness.toast;',
  'totp-test:view-transition': 'export const useViewTransition = () => globalThis.__totpTestHarness.viewTransition;',
};

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.css')) return { url: 'totp-test:css', shortCircuit: true };
  if (specifier === 'react') return { url: 'totp-test:react', shortCircuit: true };
  if (specifier === 'react-router') return { url: 'totp-test:react-router', shortCircuit: true };
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url in VIRTUAL) return { format: 'module', shortCircuit: true, source: VIRTUAL[url] };
  if (url.endsWith('/auth/AuthContext.tsx')) return { format: 'module', shortCircuit: true, source: VIRTUAL['totp-test:auth'] };
  if (url.endsWith('/components/primitives/ToastRegion.tsx')) return { format: 'module', shortCircuit: true, source: VIRTUAL['totp-test:toast'] };
  if (url.endsWith('/components/primitives/useViewTransition.ts')) return { format: 'module', shortCircuit: true, source: VIRTUAL['totp-test:view-transition'] };
  return nextLoad(url, context);
}
`;

register(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`);

function isElementNode(value: unknown): value is ElementNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

function collectNodes(node: unknown, out: ElementNode[] = []): ElementNode[] {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectNodes(item, out);
    }
    return out;
  }
  if (!isElementNode(node)) {
    return out;
  }
  out.push(node);
  const props = node.props;
  if (props) {
    if ('children' in props) {
      collectNodes(props.children, out);
    }
    if ('footer' in props) {
      collectNodes(props.footer, out);
    }
  }
  return out;
}

function extractText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractText).join('');
  }
  if (isElementNode(node) && node.props && 'children' in node.props) {
    return extractText(node.props.children);
  }
  return '';
}

function createHarnessRenderer<P>(Component: (props: P) => unknown) {
  const instance: ComponentInstance = {
    hooks: [],
    effects: new Map(),
    pendingEffects: [],
    hookCursor: 0,
    dirty: false,
  };
  let lastProps!: P;
  let lastTree: unknown = null;

  const renderOnce = (props: P) => {
    lastProps = props;
    instance.hookCursor = 0;
    instance.dirty = false;
    getHarness().current = instance;
    try {
      lastTree = Component(props);
    } finally {
      getHarness().current = null;
    }
    const pending = instance.pendingEffects.splice(0, instance.pendingEffects.length);
    for (const idx of pending) {
      const record = instance.effects.get(idx);
      if (!record) continue;
      if (record.cleanup) {
        const oldCleanup = record.cleanup;
        record.cleanup = undefined;
        oldCleanup();
      }
      const nextCleanup = record.effect();
      record.cleanup = typeof nextCleanup === 'function' ? nextCleanup : undefined;
    }
  };

  const render = (props: P) => {
    renderOnce(props);
    let safety = 0;
    while (instance.dirty && safety < 20) {
      safety += 1;
      renderOnce(lastProps);
    }
    return lastTree;
  };

  const flush = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    let safety = 0;
    while (instance.dirty && safety < 20) {
      safety += 1;
      renderOnce(lastProps);
    }
    return lastTree;
  };

  const unmount = () => {
    for (const record of instance.effects.values()) {
      if (record.cleanup) {
        const cleanup = record.cleanup;
        record.cleanup = undefined;
        cleanup();
      }
    }
    instance.effects.clear();
  };

  return {
    render,
    rerender: (props: P) => render(props),
    flush,
    getTree: () => lastTree,
    unmount,
  };
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeAuth(fetchImpl: typeof fetch): AuthContextValue {
  const api = createApiClient({ fetchImpl });
  const nowIso = new Date().toISOString();
  return {
    status: 'authenticated',
    session: {
      sessionId: 'sess-1',
      discordUserId: '111222333',
      user: {
        id: '111222333',
        username: 'operator',
        globalName: 'Operator',
        avatarUrl: null,
      },
      csrfToken: 'csrf-test',
      createdAt: nowIso,
      expiresAt: '2026-12-25T00:00:00.000Z',
      idleExpiresAt: null,
      recentAuthAt: nowIso,
    },
    csrfReady: true,
    api,
    refreshSession: async () => null,
    logout: async () => {},
    startDiscordLogin: () => {},
    startRecentAuth: () => {},
    isRecentAuthValid: () => true,
  };
}

function allowDecision(
  capability: Capability,
  authoritySources: readonly AuthoritySource[],
  reasonCode: ReasonCode = 'OWNER'
): CapabilityDecisionDTO {
  return {
    capability,
    allowed: true,
    decisionCode: 'ALLOW',
    reasonCode,
    authoritySources,
    safeExplanation: `Allowed: ${capability}`,
  };
}

function makeAccount(
  id: string,
  accountName: string,
  issuer: string | null
): PersonalTOTPMetadataDTO {
  const capabilities: ExactCapabilitySummaryDTO = {
    target: { type: 'TOTP_ACCOUNT', id },
    decisions: [
      allowDecision('totp.account.manage', ['TOTP_OWNER']),
      allowDecision('totp.code.read', ['TOTP_OWNER']),
      allowDecision('totp.recovery.read', ['TOTP_OWNER']),
    ],
  };
  return {
    kind: 'TOTP_ACCOUNT',
    scope: 'PERSONAL',
    id,
    accountName,
    issuer,
    accountVersion: '1',
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    capabilities,
  };
}

function clickTreeButton(tree: unknown, label: string): void {
  const btn = collectNodes(tree).find(
    (n) => n.type === 'button' && extractText(n).trim() === label
  );
  assert.ok(btn && typeof btn.props?.onClick === 'function', `Missing button: ${label}`);
  (btn.props.onClick as () => void)();
}

async function submitTreeForm(tree: unknown, id: string): Promise<void> {
  const form = collectNodes(tree).find((n) => n.type === 'form' && n.props?.id === id);
  assert.ok(form && typeof form.props?.onSubmit === 'function', `Missing form: ${id}`);
  await (form.props.onSubmit as (event: { preventDefault: () => void }) => Promise<void>)({
    preventDefault: () => {},
  });
}

describe('TOTP dialog reset and route-transition cleanup (PSL-INV-007)', () => {
  let originalWindow: unknown;

  before(() => {
    originalWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = globalThis;
    globalThis.__totpTestHarness = {
      current: null,
      params: {},
      auth: makeAuth(async () => createJsonResponse({ csrfToken: 'csrf-test' })),
      toast: { notify: () => 'toast-1', dismiss: () => {}, clearAll: () => {} },
      viewTransition: { navigateWithTransition: async () => {} },
    };
  });

  after(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    globalThis.__totpTestHarness = undefined;
  });

  it('TotpRecoveryDialog wipes revealed recovery key on programmatic open:true->false and accountId change', async () => {
    const { TotpRecoveryDialog } = await import('./TotpRecoveryDialog.js');
    getHarness().auth = makeAuth(async (input) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return createJsonResponse({ discordUserId: '111222333', csrfToken: 'csrf-test' });
      }
      return createJsonResponse({ recoveryKey: 'REC-PLAIN-SECRET-A' });
    });

    const renderer = createHarnessRenderer(TotpRecoveryDialog);
    renderer.render({
      open: true,
      accountId: 'acc-a',
      currentPath: '/totp/acc-a',
      onClose: () => {},
    });

    const revealFlow = async () => {
      const checkbox = collectNodes(renderer.getTree()).find(
        (n) => n.type === 'input' && n.props?.type === 'checkbox'
      );
      assert.ok(checkbox && typeof checkbox.props?.onChange === 'function');
      (checkbox.props.onChange as (event: { target: { checked: boolean } }) => void)({
        target: { checked: true },
      });
      await renderer.flush();
      await submitTreeForm(renderer.getTree(), 'recovery-reveal-form');
      await renderer.flush();
    };

    await revealFlow();
    assert.ok(
      collectNodes(renderer.getTree()).some(
        (n) =>
          n.props?.['data-testid'] === 'totp-recovery-key' &&
          extractText(n) === 'REC-PLAIN-SECRET-A'
      )
    );

    // Programmatic close (open: true -> false) must wipe plaintext secret immediately.
    renderer.rerender({
      open: false,
      accountId: 'acc-a',
      currentPath: '/totp/acc-a',
      onClose: () => {},
    });
    assert.equal(
      collectNodes(renderer.getTree()).some(
        (n) => n.props?.['data-testid'] === 'totp-recovery-key'
      ),
      false
    );

    // Re-open, reveal again, then transition /totp/acc-a -> /totp/acc-b while open.
    renderer.rerender({
      open: true,
      accountId: 'acc-a',
      currentPath: '/totp/acc-a',
      onClose: () => {},
    });
    await revealFlow();
    assert.ok(
      collectNodes(renderer.getTree()).some((n) => n.props?.['data-testid'] === 'totp-recovery-key')
    );

    renderer.rerender({
      open: true,
      accountId: 'acc-b',
      currentPath: '/totp/acc-b',
      onClose: () => {},
    });
    assert.equal(
      collectNodes(renderer.getTree()).some(
        (n) => n.props?.['data-testid'] === 'totp-recovery-key'
      ),
      false
    );
    renderer.unmount();
  });

  it('TotpLinkConsentDialog clears created consent and form state on open:true->false and accountId change', async () => {
    const { TotpLinkConsentDialog } = await import('./TotpLinkConsentDialog.js');
    getHarness().auth = makeAuth(async (input) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return createJsonResponse({ discordUserId: '111222333', csrfToken: 'csrf-test' });
      }
      return createJsonResponse({
        id: 'consent-one-time-secret',
        expiresAt: '2026-12-24T22:00:00.000Z',
        delegationPolicy: { allowDelegation: false },
      });
    });

    const renderer = createHarnessRenderer(TotpLinkConsentDialog);
    renderer.render({
      open: true,
      accountId: 'acc-a',
      defaultOwnerId: '111222333',
      onClose: () => {},
    });

    const resourceInput = collectNodes(renderer.getTree()).find(
      (n) => n.type === 'input' && n.props?.id === 'consent-resource-id'
    );
    assert.ok(resourceInput && typeof resourceInput.props?.onChange === 'function');
    (resourceInput.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'res-target-1' },
    });
    await renderer.flush();

    await submitTreeForm(renderer.getTree(), 'totp-link-consent-form');
    await renderer.flush();
    assert.ok(extractText(renderer.getTree()).includes('consent-one-time-secret'));

    // Switching accountId must immediately clear createdConsent and form inputs.
    renderer.rerender({
      open: true,
      accountId: 'acc-b',
      defaultOwnerId: '111222333',
      onClose: () => {},
    });
    assert.equal(extractText(renderer.getTree()).includes('consent-one-time-secret'), false);
    const resetInput = collectNodes(renderer.getTree()).find(
      (n) => n.type === 'input' && n.props?.id === 'consent-resource-id'
    );
    assert.equal(resetInput?.props?.value, '');
    renderer.unmount();
  });

  it('TotpManageDialogs hydrates on editOpen && account and wipes fields on close or account change', async () => {
    const { TotpManageDialogs } = await import('./TotpManageDialogs.js');
    const accountA = makeAccount('acc-a', 'GitHub Ops', 'GitHub');
    const accountB = makeAccount('acc-b', 'AWS Root', 'AWS');

    const baseManageProps = {
      onEditClose: () => {},
      onUpdated: () => {},
      deleteOpen: false,
      onDeleteClose: () => {},
      onDeleted: () => {},
    };
    const renderer = createHarnessRenderer(TotpManageDialogs);
    renderer.render({ ...baseManageProps, account: accountA, editOpen: true });

    const getEditInputs = () => {
      const nodes = collectNodes(renderer.getTree());
      return {
        name: nodes.find((n) => n.type === 'input' && n.props?.id === 'edit-totp-name')?.props
          ?.value,
        issuer: nodes.find((n) => n.type === 'input' && n.props?.id === 'edit-totp-issuer')?.props
          ?.value,
      };
    };

    assert.deepEqual(getEditInputs(), { name: 'GitHub Ops', issuer: 'GitHub' });

    // Programmatic close while account is still populated must wipe both inputs.
    renderer.rerender({ ...baseManageProps, account: accountA, editOpen: false });
    assert.deepEqual(getEditInputs(), { name: '', issuer: '' });

    // Re-opening for accountB must hydrate accountB values cleanly.
    renderer.rerender({ ...baseManageProps, account: accountB, editOpen: true });
    assert.deepEqual(getEditInputs(), { name: 'AWS Root', issuer: 'AWS' });
    renderer.unmount();
  });

  it('TotpAccountDetailPage closes all modal dialogs on accountId route transition', async () => {
    const { TotpAccountDetailPage } = await import('./TotpAccountDetailPage.js');
    const { TotpRecoveryDialog } = await import('./TotpRecoveryDialog.js');
    const { TotpLinkConsentDialog } = await import('./TotpLinkConsentDialog.js');
    const { TotpManageDialogs } = await import('./TotpManageDialogs.js');

    const accountA = makeAccount('acc-a', 'Account A', 'Issuer A');
    const accountB = makeAccount('acc-b', 'Account B', 'Issuer B');
    getHarness().params = { accountId: 'acc-a' };
    getHarness().auth = makeAuth(async (input) => {
      const url = String(input);
      if (url.includes('/acc-b')) return createJsonResponse(accountB);
      return createJsonResponse(accountA);
    });

    const renderer = createHarnessRenderer(TotpAccountDetailPage);
    renderer.render(undefined as never);
    await renderer.flush();

    // Open all four dialogs on /totp/acc-a
    for (const label of [
      'Rename account',
      'Delete account',
      'Create link consent',
      'Reveal recovery key',
    ]) {
      clickTreeButton(renderer.getTree(), label);
    }
    await renderer.flush();

    const getDialogStates = () => {
      const nodes = collectNodes(renderer.getTree());
      const recovery = nodes.find((n) => n.type === TotpRecoveryDialog);
      const consent = nodes.find((n) => n.type === TotpLinkConsentDialog);
      const manage = nodes.find((n) => n.type === TotpManageDialogs);
      return {
        recoveryOpen: recovery?.props?.open,
        consentOpen: consent?.props?.open,
        editOpen: manage?.props?.editOpen,
        deleteOpen: manage?.props?.deleteOpen,
      };
    };

    assert.deepEqual(getDialogStates(), {
      recoveryOpen: true,
      consentOpen: true,
      editOpen: true,
      deleteOpen: true,
    });

    // Navigate /totp/acc-a -> /totp/acc-b: all dialogs must close in effect cleanup.
    getHarness().params = { accountId: 'acc-b' };
    renderer.rerender(undefined as never);
    await renderer.flush();

    assert.deepEqual(getDialogStates(), {
      recoveryOpen: false,
      consentOpen: false,
      editOpen: false,
      deleteOpen: false,
    });
    renderer.unmount();
  });

  it('ResourceTotpPage closes all modal dialogs and wipes request state on resourceId route transition', async () => {
    const { ResourceTotpPage } = await import('./ResourceTotpPage.js');
    const { ResourceTotpLinkDialog } = await import('./ResourceTotpLinkDialog.js');
    const { ResourceTotpDelegationDialog } = await import('./ResourceTotpDelegationDialog.js');
    const { ConfirmDialog, ModalDialog } =
      await import('../../components/primitives/ModalDialog.js');

    const unlinkedState: ResourceTotpStateDTO = {
      kind: 'TOTP_UNLINKED',
      scope: 'LINKED',
      resourceId: 'res-unlinked',
      linked: false,
      capabilities: {
        target: { type: 'RESOURCE', id: 'res-unlinked' },
        decisions: [allowDecision('totp.link.manage', ['RESOURCE_OWNER'])],
      },
    };

    const linkedState = (id: string): ResourceTotpStateDTO => ({
      linked: true,
      kind: 'TOTP_ACCOUNT',
      scope: 'LINKED',
      resourceId: id,
      id: 'totp-1',
      accountName: 'Prod 2FA',
      issuer: 'GitHub',
      accountVersion: '1',
      linkVersion: '1',
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
      delegationEnvelope: null,
      capabilities: {
        target: { type: 'RESOURCE', id },
        decisions: [
          allowDecision('totp.link.manage', ['RESOURCE_OWNER']),
          allowDecision('totp.account.manage', ['TOTP_OWNER']),
          {
            capability: 'totp.code.read',
            allowed: false,
            decisionCode: 'APPROVAL_REQUIRED',
            reasonCode: 'NO_ROLE',
            authoritySources: [],
            safeExplanation: 'Requires guardian approval.',
          },
          allowDecision('request.create', ['AUTHENTICATED_SUBJECT'], 'AUTHENTICATED_SUBJECT'),
        ],
      },
    });

    let failRequestSubmit = true;
    getHarness().params = { resourceId: 'res-unlinked' };
    getHarness().auth = makeAuth(async (input, init) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return createJsonResponse({ discordUserId: '111222333', csrfToken: 'csrf-test' });
      }
      if (url === '/api/requests' && init?.method === 'POST') {
        if (failRequestSubmit) {
          return createJsonResponse({ message: 'Policy rejected request' }, 400);
        }
        return createJsonResponse(
          { requestId: 'req-created-123', expiresAt: '2026-12-24T22:05:00.000Z' },
          201
        );
      }
      if (url.includes('/res-unlinked/')) {
        return createJsonResponse(unlinkedState);
      }
      if (url.includes('/res-b/')) {
        return createJsonResponse(linkedState('res-b'));
      }
      return createJsonResponse(linkedState('res-a'));
    });

    const renderer = createHarnessRenderer(ResourceTotpPage);
    renderer.render(undefined as never);
    await renderer.flush();

    const getDialogs = () => {
      const nodes = collectNodes(renderer.getTree());
      return {
        linkOpen: nodes.find((n) => n.type === ResourceTotpLinkDialog)?.props?.open,
        delegationOpen: nodes.find((n) => n.type === ResourceTotpDelegationDialog)?.props?.open,
        unlinkOpen: nodes.find((n) => n.type === ConfirmDialog)?.props?.open,
        requestModal: nodes.find((n) => n.type === ModalDialog),
      };
    };

    // 1. Open link dialog on unlinked resource, then transition to res-a -> linkOpen must close.
    clickTreeButton(renderer.getTree(), 'Link personal TOTP');
    await renderer.flush();
    assert.equal(getDialogs().linkOpen, true);

    getHarness().params = { resourceId: 'res-a' };
    renderer.rerender(undefined as never);
    await renderer.flush();
    assert.equal(getDialogs().linkOpen, false);

    // 2. On linked res-a: open Unlink, Delegation, and Request dialogs + trigger requestError.
    for (const label of ['Unlink TOTP', 'Create delegation consent', 'Request 2FA access']) {
      clickTreeButton(renderer.getTree(), label);
    }
    await renderer.flush();
    await submitTreeForm(renderer.getTree(), 'request-totp-access-form');
    await renderer.flush();

    let dialogs = getDialogs();
    assert.equal(dialogs.unlinkOpen, true);
    assert.equal(dialogs.delegationOpen, true);
    assert.equal(dialogs.requestModal?.props?.open, true);
    assert.ok(extractText(dialogs.requestModal).includes('Policy rejected request'));

    // Transition res-a -> res-b: all dialogs must close and requestError must clear.
    getHarness().params = { resourceId: 'res-b' };
    renderer.rerender(undefined as never);
    await renderer.flush();

    dialogs = getDialogs();
    assert.equal(dialogs.unlinkOpen, false);
    assert.equal(dialogs.delegationOpen, false);
    assert.equal(dialogs.requestModal?.props?.open, false);
    assert.equal(extractText(dialogs.requestModal).includes('Policy rejected request'), false);

    // 3. On res-b: submit successful access request so createdRequest is populated, then transition to res-c.
    failRequestSubmit = false;
    clickTreeButton(renderer.getTree(), 'Request 2FA access');
    await renderer.flush();
    await submitTreeForm(renderer.getTree(), 'request-totp-access-form');
    await renderer.flush();
    assert.ok(extractText(getDialogs().requestModal).includes('req-created-123'));

    getHarness().params = { resourceId: 'res-c' };
    renderer.rerender(undefined as never);
    await renderer.flush();
    dialogs = getDialogs();
    assert.equal(dialogs.requestModal?.props?.open, false);
    assert.equal(extractText(dialogs.requestModal).includes('req-created-123'), false);

    renderer.unmount();
  });
});
