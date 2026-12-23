# Optional OpenChamber bridge

This bridge is maintained in a separate OpenChamber checkout, not shipped in
Quartermaster. Native routing in stock OpenChamber does not require it. An
extension needs a host build that supports the capability and an explicit grant.
The results below are dated evidence, not a compatibility promise for every
current OpenChamber release.

**Verified result (2026-10-01): a maintainer-authorized OpenChamber checkout
contains a host-mediated bridge to the active project's Quartermaster RPC, and
it passed a live smoke test on a disposable host.** The SDK exposes an explicit
`quartermaster` capability on wire API v1. The host chooses the active project,
authenticates through its OpenCode runtime, and permits only read-only `select`,
`explain`, `status`, and `report` calls. The guest cannot choose project scope,
an endpoint, an RPC ID, or credentials. The bridge does not use `host.request`
or `serviceRequest`, add a proxy or listener, or expose OpenCode credentials.
The reviewed bridge was a first-party capability in the authorized OpenChamber
checkout.

## Local implementation and verification

The iframe may learn the active project/session directory through the existing
guest context. `host.quartermaster` accepts no directory, and its `report`
input omits `projectID`. The host captures the active directory and calls the
fixed `quartermaster` RPC through OpenChamber's directory-scoped OpenCode client
and authenticated runtime. The guest does not choose a URL, auth header,
credential, directory, or RPC ID. A report result may contain Quartermaster's
`projectID`.

The host checks the explicit capability and enabled state, aborts on runtime
change or pane cleanup, and rejects stale runtime, directory, frame, or grant
results. SDK tests cover input/result validation and fixed scoped-client
transport, output limits, and abort behavior. A UI integration test covers grant
revocation while a call is in flight. Runtime, directory, and frame stale checks
are source-reviewed; only project switching and disconnect were exercised on
the live host.

## Live host smoke (2026-10-01)

- Used a disposable isolated OpenChamber/OpenCode host with fixture projects A
  and B. No packaged desktop credentials were used.
- Guest calls reached the real `POST /api/rpc/quartermaster/status` and
  `/api/rpc/quartermaster/report` routes through the host's authenticated
  runtime. Project A returned `status: "unconfigured"` for status and
  `status: "ok"` for report. The former is a valid Quartermaster response.
- Switched the active project from A to B in the host UI. The guest called
  status and report without sending a directory or project ID. The fresh report
  identified project B and had a different `projectID` from project A.
- Paused a real status response, disabled the guest, and confirmed the iframe
  disappeared and the in-flight request was canceled (`canceled: true`,
  `net::ERR_ABORTED`). The guest received no result. After re-enabling it with
  only the `quartermaster` grant and reopening the panel, a fresh report
  succeeded for project B.

OpenChamber maintainers own the implementation in `packages/sdk` and
`packages/ui`; Quartermaster owns the RPC contract and this evidence. The smoke
proves active-project switching and disconnect isolation, not the full panel,
options editor, accessibility or every stale-response case. Directory/runtime/
frame stale-result checks were source-reviewed; an automated UI test covers
grant revocation while a call is in flight.

## Separate options capability

The options editor uses a distinct `quartermaster-options` capability; it does
not widen the read-only `quartermaster` grant. The host checks the grant and
enabled state, binds requests to the active project, and exposes only fixed
`readOptions` and `applyOptions` methods. Guest input contains options and the
revision returned by `readOptions`, never a path, project ID, endpoint,
credential or RPC ID.

These methods use Quartermaster's shared project-options reader and writer.
It validates options, rejects stale revisions, backs up the winning file and
preserves unrelated configuration. If cancellation or an error interrupts a
write, it attempts to restore the original text; this is not a transactional
filesystem guarantee. No absolute or backup path is returned to the extension.
See the [options contract](PLUGIN_INTEGRATION.md#configuration-editing-capability).
