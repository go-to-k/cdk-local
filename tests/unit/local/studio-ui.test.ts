import { describe, it, expect } from 'vite-plus/test';
import { renderStudioHtml } from '../../../src/local/studio-ui.js';

describe('renderStudioHtml', () => {
  it('renders a full HTML document branded with the CLI name', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('CDK Local Studio');
    expect(html).toContain('MyStack');
    expect(html).toContain('id="targets"');
    expect(html).toContain('id="workspace"');
    expect(html).toContain('id="timeline"');
    expect(html).toContain('id="log-search"');
    expect(html).toContain('/api/logs?q=');
    expect(html).toContain('/api/history');
    expect(html).toContain('/api/invocations/');
  });

  it('embeds the per-target OPTION_SPECS for the UI to render controls from', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('window.__OPTION_SPECS__ =');
    expect(html).toContain('"--env-vars"');
    expect(html).toContain('"--tls"');
    expect(html).toContain('"--max-tasks"');
    expect(html).not.toMatch(/__OPTION_SPECS__ = [^;]*<\//);
  });

  it('treats agentcore-ws as a serve kind with the AgentCore row label', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain("'agentcore-ws'");
    expect(html).toContain("'agentcore-ws': 'AgentCore'");
    expect(html).toContain('"--no-verify-auth"');
  });

  it('embeds the auto-derived full flag catalog for the "All options" section (issue #301)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('window.__FLAG_CATALOG__ =');
    expect(html).toContain('"command":"start-api"');
    expect(html).toContain('"command":"invoke-agentcore"');
    expect(html).toContain('"command":"start-agentcore"');
    expect(html).not.toMatch(/__FLAG_CATALOG__ =[^;]*"--from-cfn-stack"/);
    expect(html).not.toMatch(/__FLAG_CATALOG__ = [^;]*<\//);
  });

  it('renders the collapsed "All options" section with a raw extra-args input', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('function buildAllOptions');
    expect(html).toContain("el('details', 'all-options')");
    expect(html).toContain("el('input', 'raw-args')");
    expect(html).toContain('FLAG_CATALOG = window.__FLAG_CATALOG__');
    expect(html).toContain('body.rawArgs = rawArgs');
    expect(html).toContain('collectRaw');
    expect(html).toContain('Object.keys(out).length ? out : undefined');
  });

  it('renders an image-override Dockerfile picker for a pinned ecs service (issue #301)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('function buildImageOverridePicker');
    expect(html).toContain("el('select', 'image-override-select')");
    expect(html).toContain("(meta.kind === 'ecs' || meta.kind === 'ecs-task') && meta.pinned");
    expect(html).toContain('body.imageOverride = imageOverride');
    expect(html).toContain('studioDockerfiles = Array.isArray(data.dockerfiles)');
  });

  it('makes AgentCore a single-shot invoke target with its own options (issue #303)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain("INVOKE_KINDS = ['lambda', 'agentcore']");
    expect(html).toContain('"--ws"');
    expect(html).toContain('"--sigv4"');
    expect(html).toContain('"--session-id"');
    expect(html).toContain('INVOKE_KINDS.includes(ev.kind)');
  });

  it('embeds a WebSocket console for served WebSocket APIs (issue #303)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('function renderWsConsole');
    expect(html).toContain('new WebSocket(wsUrl)');
    expect(html).toContain("/^wss?:/.test(u)");
    expect(html).toContain('ws.appendChild(renderWsConsole(wsEndpoint))');
    expect(html).toContain('function closeActiveWs');
    expect(html).toContain('closeActiveWs();');
    expect(html).toContain('if (!running) closeActiveWs();');
    expect(html).toContain("typeof d.text === 'function'");
  });

  it('renders the apply-on-change Session bar (issue #301)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('id="session-bar"');
    expect(html).toContain('id="sess-cfn"');
    expect(html).toContain('id="sess-role"');
    expect(html).toContain('id="sess-watch"');
    expect(html).toContain('/api/config');
    expect(html).not.toContain('id="sess-save"');
    expect(html).toContain('function applyConfig');
    expect(html).toContain("document.getElementById('sess-watch').addEventListener('change', applyConfig)");
  });

  it('gives --assume-role a checkbox so the Session bar bindings are symmetric (issue #343)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('id="sess-role-on"');
    expect(html).toContain('id="sess-role" type="text" placeholder="arn:aws:iam::…:role/…" style="display:none"');
    expect(html).toContain('assumeRole: roleOn.checked ? role.value.trim() || null : null');
    expect(html).toContain("role.style.display = roleOn.checked ? '' : 'none'");
  });

  it('renders the collapsible / zebra / filterable target pane (issue #301)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('id="target-search"');
    expect(html).toContain('function applyTargetFilter');
    expect(html).toContain('function toggleGroup');
    expect(html).toContain("el('div', 'group-body collapsed')");
    expect(html).toContain('.group-body .target.alt { background: #242424; }');
    expect(html).toContain('background: rgba(227, 194, 114, 0.12);');
    expect(html).toContain('color: #e7cd86;');
    expect(html).toContain('.group-title .count { color: #bdbdbd; flex: none; }');
    expect(html).toContain('.group-title .group-name {');
    expect(html).toContain('white-space: nowrap; overflow: hidden; text-overflow: ellipsis;');
    expect(html).toContain('color: #e7cd86; font-size: 14px;');
    expect(html).toContain('color: #9fb2d4; font-size: 12px;');
  });

  it('widens the Session-bar inputs so the placeholder is not truncated (issue #339)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('#session-bar input[type=text]');
    expect(html).toContain('min-width: 240px;');
  });

  it('renders a Clear button on the serve LOGS panel (issue #338)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain("el('button', 'log-clear', 'Clear')");
    expect(html).toContain("logsById.set(id, []);");
    expect(html).toContain('.log-clear');
  });

  it('preserves the serve composer across streamed log events (issue #334)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('serveLogPre');
    expect(html).toContain('serveLogId');
    expect(html).toContain('fillLogPre(serveLogPre, arr)');
    expect(html).not.toContain('if (shownServeId === ev.containerId) renderServeWorkspace(ev.containerId)');
  });

  it('deselects the timeline and offers a back-to-composer affordance (issues #335 / #336)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain("document.querySelectorAll('.row.sel').forEach((n) => n.classList.remove('sel'))");
    expect(html).toContain("el('button', 'reinvoke-btn', 'New request')");
  });

  it('renders an in-workspace HTTP request composer for a running serve (issue #322)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('function renderRequestComposer');
    expect(html).toContain("fetch('/api/request'");
    expect(html).toContain('renderRequestComposer(id, httpBase, captured, composerDefaults)');
    expect(html).toContain('isEcs ? st.hostUrl');
    expect(html).toContain('composer requests are captured on the timeline');
    expect(html).toContain('.req-composer .req-result .req-req h3,');
    expect(html).toContain('.section.serve-logs h3,');
    expect(html).toContain('.section.detail-out h3 { color: #e3d18a; }');
    expect(html).toContain('.section.started-with h3,');
    expect(html).toContain('.section.endpoints h3,');
    expect(html).toContain('.req-composer > .opt-label { color: #6cb6ff; }');
    expect(html).toContain('.req-composer .req-result .opt-label {');
    expect(html).toContain('letter-spacing: 0.7px; color: #6cb6ff;');
  });

  it('clarifies the curl-able proxy port vs the child internal port (issue #325)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('curl these — captured on the timeline.');
    expect(html).toContain('the serve child internal port');
    expect(html).toContain('any 127.0.0.1 port below is the serve child internal port');
    expect(html).toContain('use the Endpoints above');
  });

  it('wires the re-invoke flow into the composer + timeline (issue #284)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('function renderComposer(id, kind, eventText, reinvokeOf)');
    expect(html).toContain("url = '/api/reinvoke'");
    expect(html).toContain('invocationId: active.reinvokeOf, payload: event');
    expect(html).toContain('renderComposer(ev.target, ev.kind, ev.request != null ? fmt(ev.request) : ');
    expect(html).toContain("row.classList.add('reinvoke')");
    expect(html).toContain('.row.reinvoke .label::before');
    expect(html).toContain('pendingReqPrefill');
    expect(html).toContain("el('button', 'reinvoke-btn', 'Re-invoke')");
  });

  it('renders a KV / JSON headers editor in the request composer (issue #337)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('function buildHeaderEditor()');
    expect(html).toContain('const headerEditor = buildHeaderEditor()');
    expect(html).toContain('headers: headerEditor.collect()');
    expect(html).toContain('headerEditor.jsonError()');
    expect(html).not.toContain('Headers (one per line: Name: value)');
  });

  it('remembers the last-used Headers editor mode across composers (issue #345)', () => {
    const html = renderStudioHtml('MyStack', 'cdkl');
    expect(html).toContain('let lastHeaderMode');
    expect(html).toContain('lastHeaderMode = m;');
    expect(html).toContain('setMode(lastHeaderMode)');
    expect(html).toContain('ta.value = JSON.stringify(headersObj');
  });

  it('HTML-escapes the interpolated app label and CLI name (no injection)', () => {
    const html = renderStudioHtml('<script>alert(1)</script>', '"&<>');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&quot;&amp;&lt;&gt;');
  });
});
