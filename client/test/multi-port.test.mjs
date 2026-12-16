// Copyright 2026 JesseFather
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Tunnel } = require('../src/main/tunnel.js');
const { SessionController, State } = require('../src/main/session.js');

class StubBackend extends EventEmitter {
  constructor() {
    super();
    this.kind = 'fake';
    this.dialed = [];
  }
  async rpc() { throw new Error('这份用例不发 RPC'); }
  async dial(host, port) {
    this.dialed.push([host, port]);
    throw new Error('这份用例不真的拨号');
  }
}

test('辅助服务端口隧道用系统分配的本地端口，并能正常停止', async () => {
  const t = new Tunnel({ backend: new StubBackend() });
  try {
    const r = await t.start({
      target: '203.0.113.9:55002', ephemeral: true, excludePorts: new Set(),
    });
    assert.ok(Number.isInteger(r.port) && r.port > 0, repr(r));
    assert.equal(r.shifted, false);
    assert.equal(t.state, 'listening');
    assert.equal(t.origin, `http://127.0.0.1:${r.port}`);
  } finally {
    await t.stop();
  }
  assert.equal(t.state, 'stopped');
});

function repr(v) { return JSON.stringify(v); }

test('多端口会话为槽位大于 0 的端口建辅助隧道，并在快照里给出本地端口', async () => {
  const backend = new StubBackend();
  const ctrl = new SessionController({ backend });
  ctrl.state = State.RUNNING;
  ctrl.sessionId = 's-multi';
  ctrl.session = {
    session_id: 's-multi', job_id: '42', state: 'enrolled',
    node: 'node01', node_ip: '127.0.0.1', service_port: 55001,
    tunnel_target: '127.0.0.1:55001',
    service_ports: [{ slot: 0, port: 55001 }, { slot: 1, port: 55002 }],
    resources: { cpus: 2, mem: '8G', gres: null },
  };
  ctrl._tunnelPort = 18091;
  ctrl._lastTarget = '127.0.0.1:55001';
  ctrl.tunnel = {
    state: 'listening', origin: 'http://127.0.0.1:18091', port: 18091,
    target: { raw: '127.0.0.1:55001' },
    on() {}, async stop() {}, async start() { return { port: 18091, shifted: false }; },
  };
  try {
    await ctrl._syncExtraTunnels();
    const snap = ctrl.snapshot();
    assert.deepEqual(snap.servicePorts.map((x) => x.slot), [0, 1]);
    assert.equal(snap.servicePorts[0].localPort, 18091);
    assert.equal(snap.servicePorts[1].port, 55002);
    assert.ok(Number.isInteger(snap.servicePorts[1].localPort)
      && snap.servicePorts[1].localPort > 0, repr(snap.servicePorts));
    assert.equal(snap.servicePorts[1].tunnelState, 'listening');
    assert.equal(snap.servicePorts[1].origin,
      `http://127.0.0.1:${snap.servicePorts[1].localPort}`);
  } finally {
    await ctrl._stopExtraTunnels();
  }
  assert.equal(ctrl._extraTunnels.size, 0);
});
