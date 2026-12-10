/**
 * The shipped connector definitions (src/connectors/definitions/*.yaml) must
 * keep every write behind a human approval, because the proxy runs an action
 * with the connected account of the person who created the task, not with the
 * agent's own.
 *
 * Contract pinned here:
 *   - every action whose method is PUT, POST, PATCH or DELETE has
 *     requiresApproval: true and riskLevel medium or higher
 *   - the check reads every YAML file in the definitions directory, so a new
 *     definition with an ungated write fails it
 *   - jira.updateIssue, through the real proxy and the real definition, ends
 *     in an approval request and never reaches the provider
 *
 * This is a separate file from connectorProxyApproval.test.ts because that one
 * mocks the connector registry, and here the registry loads the real files.
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import express from 'express';
import request from './helpers/loopbackRequest';

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  default: {
    agentToken: { findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    connectorPermission: { findUnique: jest.fn() },
    approvalRequest: { findFirst: jest.fn(), create: jest.fn() },
    task: { findUnique: jest.fn() },
    message: { create: jest.fn() },
    room: { update: jest.fn() },
    roomParticipant: { findMany: jest.fn(), findUnique: jest.fn() },
  },
}));
jest.mock('../services/tokenManager', () => ({ resolveToken: jest.fn() }));
jest.mock('../services/auditService', () => ({ logAuditEvent: jest.fn() }));
jest.mock('../services/inboxService', () => ({ createInboxItems: jest.fn() }));
jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import prisma from '../lib/prisma';
import { loadDefinitions } from '../connectors/registry';
import { resolveToken } from '../services/tokenManager';
import { connectorRoutes } from '../connectors/proxy';
import type { ConnectorDefinition } from '../connectors/types';

const DEFINITIONS_DIR = path.resolve(__dirname, '../connectors/definitions');
const WRITE_METHODS = new Set(['PUT', 'POST', 'PATCH', 'DELETE']);
const RISK_AT_LEAST_MEDIUM = new Set(['medium', 'high', 'critical']);

const definitions: ConnectorDefinition[] = fs
  .readdirSync(DEFINITIONS_DIR)
  .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
  .map((f) => yaml.load(fs.readFileSync(path.join(DEFINITIONS_DIR, f), 'utf8')) as ConnectorDefinition);

const writeActions = definitions.flatMap((def) =>
  def.actions
    .filter((a) => WRITE_METHODS.has(String(a.method).toUpperCase()))
    .map((a) => ({ name: `${def.id} / ${a.id}`, action: a })),
);

describe('connector definitions: every write action needs a human approval', () => {
  it('finds definitions and write actions to check', () => {
    expect(definitions.length).toBeGreaterThan(0);
    expect(writeActions.length).toBeGreaterThan(0);
  });

  it.each(writeActions.map((w) => [w.name, w.action] as const))(
    '%s requires approval at risk medium or higher',
    (_name, action) => {
      expect(action.requiresApproval).toBe(true);
      expect(RISK_AT_LEAST_MEDIUM.has(String(action.riskLevel))).toBe(true);
    },
  );
});

describe('connector proxy with the shipped jira definition', () => {
  const prismaMock = prisma as unknown as {
    agentToken: { findUnique: jest.Mock };
    connectorPermission: { findUnique: jest.Mock };
    approvalRequest: { findFirst: jest.Mock; create: jest.Mock };
    task: { findUnique: jest.Mock };
    message: { create: jest.Mock };
    room: { update: jest.Mock };
    roomParticipant: { findMany: jest.Mock };
  };
  const AGENT = 'agent-user-1';
  const app = express();
  app.use(express.json());
  app.use('/api/connectors', connectorRoutes);
  let fetchMock: jest.SpyInstance;

  beforeAll(() => {
    loadDefinitions(DEFINITIONS_DIR);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prismaMock.agentToken.findUnique.mockResolvedValue({ userId: AGENT, isActive: true, status: 'active' });
    prismaMock.connectorPermission.findUnique.mockResolvedValue({ allowedActions: [] });
    prismaMock.task.findUnique.mockResolvedValue({
      id: 'task-1',
      createdBy: 'human-1',
      assignedTo: AGENT,
      projectId: 'proj-1',
      project: { roomId: null },
    });
    prismaMock.approvalRequest.findFirst.mockResolvedValue(null);
    prismaMock.approvalRequest.create.mockResolvedValue({ id: 'approval-1', reason: '' });
    prismaMock.roomParticipant.findMany.mockResolvedValue([]);
    (resolveToken as jest.Mock).mockResolvedValue('oauth-token');
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => '',
    } as unknown as Response);
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('answers jira.updateIssue with a pending approval and does not call Jira', async () => {
    const res = await request(app)
      .post('/api/connectors/jira/actions/jira.updateIssue')
      .set('Authorization', 'Bearer byoa_test-token')
      .send({ taskId: 'task-1', cloudId: 'c1', issueKey: 'ABC-1', summary: 'new title' });

    expect(res.status).toBe(202);
    expect(res.body.requiresApproval).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolveToken).not.toHaveBeenCalled();
  });
});
