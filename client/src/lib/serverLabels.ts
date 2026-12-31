/**
 * The one place that turns a value the server sends into a translation key.
 * A value without an entry gets a general word, so no page shows the raw key.
 */
function labelKeys(
  entries: Record<string, string>,
  fallback: string,
): (value: string) => string {
  // A Map, so a value such as "constructor" is not found on a prototype.
  const keys = new Map(Object.entries(entries));
  return (value) => keys.get(value) ?? fallback;
}

export const inboxTypeLabelKey = labelKeys(
  {
    "chat.mentioned": "inbox.type.chatMentioned",
    "project.team.invited": "inbox.type.projectTeamInvited",
    "task.assigned": "inbox.type.taskAssigned",
    "project.workflow.updated": "inbox.type.projectWorkflowUpdated",
    "project.context.updated": "inbox.type.projectContextUpdated",
    "project.attachment.added": "inbox.type.projectAttachmentAdded",
    "project.attachment.removed": "inbox.type.projectAttachmentRemoved",
    "task.attachment.added": "inbox.type.taskAttachmentAdded",
    "task.attachment.removed": "inbox.type.taskAttachmentRemoved",
    "task.reviewer.assigned": "inbox.type.taskReviewerAssigned",
    "task.status.changed": "inbox.type.taskStatusChanged",
    "task.review_requested": "inbox.type.taskReviewRequested",
    "task.due_date.changed": "inbox.type.taskDueDateChanged",
    "task.deleted": "inbox.type.taskDeleted",
    "task.completed": "inbox.type.taskCompleted",
    "room.invited": "inbox.type.roomInvited",
    approval_request: "inbox.type.approvalRequest",
    "system.update": "inbox.type.systemUpdate",
  },
  "inbox.type.other",
);

export const approvalStatusLabelKey = labelKeys(
  {
    pending: "approvals.status.pending",
    approved: "approvals.status.approved",
    rejected: "approvals.status.rejected",
  },
  "approvals.status.other",
);

export const approvalRiskLabelKey = labelKeys(
  {
    low: "approvals.riskLevel.low",
    medium: "approvals.riskLevel.medium",
    high: "approvals.riskLevel.high",
    critical: "approvals.riskLevel.critical",
  },
  "approvals.riskLevel.other",
);

/**
 * The actions the server records with a project id, so the only ones a project
 * activity page can show. The page's filter offers these, in this order.
 */
const PROJECT_ACTIVITY_ACTION_KEYS: Record<string, string> = {
  "task.claim": "projectActivity.action.taskClaim",
  "task.update": "projectActivity.action.taskUpdate",
  "task.assignee_reassigned": "projectActivity.action.taskAssigneeReassigned",
  "attachment.read": "projectActivity.action.attachmentRead",
  "memory.read": "projectActivity.action.memoryRead",
  "screening.run": "projectActivity.action.screeningRun",
  "approval.approved": "projectActivity.action.approvalApproved",
  "approval.rejected": "projectActivity.action.approvalRejected",
  "approval.decide.denied": "projectActivity.action.approvalDecideDenied",
};

export const PROJECT_ACTIVITY_ACTIONS = Object.keys(PROJECT_ACTIVITY_ACTION_KEYS);

export const projectActivityActionLabelKey = labelKeys(
  PROJECT_ACTIVITY_ACTION_KEYS,
  "projectActivity.action.other",
);

export const projectActivityResourceLabelKey = labelKeys(
  {
    task: "projectActivity.resource.task",
    approval: "projectActivity.resource.approval",
    attachment: "projectActivity.resource.attachment",
    memory: "projectActivity.resource.memory",
    module_run: "projectActivity.resource.moduleRun",
  },
  "projectActivity.resource.other",
);
