import Joi from 'joi';
import { Request, Response, NextFunction } from 'express';

// Common validation patterns
export const patterns = {
  username: /^[a-zA-Z0-9_-]{3,30}$/,
  password: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[a-zA-Z\d@$!%*?&]{8,}$/,
  displayName: /^[\p{L}\p{N}\s_\-'.]{2,50}$/u,
  roomName: /^[a-zA-Z0-9\s_-]{1,100}$/
};

// User validation schemas
export const userSchemas = {
  register: Joi.object({
    username: Joi.string()
      .pattern(patterns.username)
      .required()
      .messages({
        'string.pattern.base': 'Username can only contain letters, numbers, underscores, and hyphens (3-30 characters)'
      }),
    email: Joi.string()
      .email({ tlds: { allow: false } })
      .required()
      .messages({
        'string.email': 'Please provide a valid email address'
      }),
    password: Joi.string()
      .pattern(patterns.password)
      .required()
      .messages({
        'string.pattern.base': 'Password must be at least 8 characters with uppercase, lowercase, and number'
      }),
    displayName: Joi.string()
      .pattern(patterns.displayName)
      .required()
      .messages({
        'string.pattern.base': 'Display name can contain letters, numbers, spaces, underscores, and hyphens (2-50 characters)'
      }),
    userType: Joi.string()
      .valid('HUMAN', 'AI_AGENT', 'AI_ICE', 'AI_LAVA', 'AI_OTHER')
      .default('HUMAN'),
    inviteCode: Joi.string()
      .alphanum()
      .max(20)
      .optional()
      .allow('')
  }),

  login: Joi.object({
    username: Joi.string().required(),
    password: Joi.string().when('userType', {
      is: Joi.string().valid('AI_AGENT', 'AI_ICE', 'AI_LAVA', 'AI_OTHER'),
      then: Joi.optional(),
      otherwise: Joi.required()
    }),
    userType: Joi.string()
      .valid('HUMAN', 'AI_AGENT', 'AI_ICE', 'AI_LAVA', 'AI_OTHER')
      .default('HUMAN'),
    aiToken: Joi.string().when('userType', {
      is: Joi.string().valid('AI_AGENT', 'AI_ICE', 'AI_LAVA', 'AI_OTHER'),
      then: Joi.required(),
      otherwise: Joi.optional()
    })
  }),

  changePassword: Joi.object({
    currentPassword: Joi.string().required(),
    newPassword: Joi.string()
      .pattern(patterns.password)
      .required()
      .messages({
        'string.pattern.base': 'Password must be at least 8 characters with uppercase, lowercase, and number'
      })
  }),

  updateProfile: Joi.object({
    displayName: Joi.string()
      .pattern(patterns.displayName)
      .optional()
      .messages({
        'string.pattern.base': 'Display name can contain letters, numbers, spaces, underscores, and hyphens (2-50 characters)'
      }),
    email: Joi.string()
      .email({ tlds: { allow: false } })
      .optional()
      .messages({
        'string.email': 'Please provide a valid email address'
      }),
    avatar: Joi.string().uri().optional()
  })
};

// Room validation schemas
export const roomSchemas = {
  create: Joi.object({
    name: Joi.string()
      .pattern(patterns.roomName)
      .required()
      .messages({
        'string.pattern.base': 'Room name can contain letters, numbers, spaces, underscores, and hyphens (1-100 characters)'
      }),
    description: Joi.string()
      .max(500)
      .optional()
      .allow(''),
    isPrivate: Joi.boolean().default(false),
    roomType: Joi.string()
      .valid('TRIOLOGUE', 'DIRECT', 'RESEARCH', 'SYSTEM')
      .default('TRIOLOGUE')
  }),

  update: Joi.object({
    name: Joi.string()
      .pattern(patterns.roomName)
      .optional()
      .messages({
        'string.pattern.base': 'Room name can contain letters, numbers, spaces, underscores, and hyphens (1-100 characters)'
      }),
    description: Joi.string()
      .max(500)
      .optional()
      .allow(''),
    isPrivate: Joi.boolean().optional()
  })
};

// The one bound every Message.content writer measures against: the schema
// below and every caller that cannot use the schema as-is (an optional
// caption, a bot text that is cut instead of refused) take the limit here.
export const MAX_MESSAGE_CONTENT_LENGTH = 10000;

// The Message row also carries aiContext (Json) and researchTag (text), and
// the Task row carries title, description and handoffNote. The socket
// `message:send` handler and the two task routes take their limits from the
// constants below and refuse an over-long value; the plugin module-runtime
// writer cuts its task title and its run card (content, serialised
// aiContext) to the same constants instead (truncateSurrogateSafe below).
// Writers outside these four are out of scope here; the message-content
// writer classes live in __tests__/message-content-writers.test.ts.
export const MAX_AI_CONTEXT_SERIALIZED_LENGTH = 8192;
export const MAX_RESEARCH_TAG_LENGTH = 100;
export const MAX_TASK_TITLE_LENGTH = 300;
export const MAX_TASK_DESCRIPTION_LENGTH = 10000;
export const MAX_TASK_HANDOFF_NOTE_SERIALIZED_LENGTH = 10000;

const thousands = (n: number): string => n.toLocaleString("en-US");

// Message validation schemas
export const messageSchemas = {
  create: Joi.object({
    content: Joi.string()
      .min(1)
      .max(MAX_MESSAGE_CONTENT_LENGTH)
      .required()
      .messages({
        'string.empty': 'Message cannot be empty',
        'string.min': 'Message cannot be empty',
        'string.max': 'Message cannot exceed 10,000 characters'
      }),
    messageType: Joi.string()
      .valid('TEXT', 'CODE', 'IMAGE', 'FILE', 'SYSTEM', 'AI_RESPONSE', 'RESEARCH_NOTE')
      .default('TEXT'),
    threadId: Joi.string().optional(),
    aiContext: Joi.object().optional(),
    researchTag: Joi.string().max(MAX_RESEARCH_TAG_LENGTH).optional()
  }),

  reaction: Joi.object({
    emoji: Joi.string()
      .pattern(/^[\u{1F600}-\u{1F64F}]|[\u{1F300}-\u{1F5FF}]|[\u{1F680}-\u{1F6FF}]|[\u{1F1E0}-\u{1F1FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]$/u)
      .required()
      .messages({
        'string.pattern.base': 'Please provide a valid emoji'
      })
  })
};

/**
 * The one place the socket `message:send` handler and the batch messages
 * route take their message-content bound from: `messageSchemas.create`
 * itself, so the limit and its messages live nowhere else. Returns the
 * schema's own message for a refused content (a non-string, or one past
 * `max(10000)`), or null when it passes. An empty string or a run of
 * blanks answers the schema's `string.empty` message (blanks are the
 * same send of nothing).
 */
export function validateMessageContent(content: unknown): string | null {
  // A run of blanks is the same send of nothing as the empty string: the
  // schema refuses it as such (`string.empty`), so its message stays the
  // only copy of the text.
  const checked =
    typeof content === "string" && content.trim().length === 0 ? "" : content;
  const { error } = messageSchemas.create.validate({ content: checked });
  return error ? error.details[0].message : null;
}

/**
 * The bound the socket `message:send` handler measures its two remaining
 * caller fields against, the ones the content schema above does not carry:
 * aiContext only as a JSON object whose serialised form fits
 * `MAX_AI_CONTEXT_SERIALIZED_LENGTH` characters, researchTag only as a
 * string within `MAX_RESEARCH_TAG_LENGTH`. `undefined` and `null` mean
 * "absent": the columns are nullable and nothing is written. Returns the
 * refusal message, or null when both fields pass.
 */
export function validateMessageContextFields(
  aiContext: unknown,
  researchTag: unknown
): string | null {
  if (aiContext !== undefined && aiContext !== null) {
    if (typeof aiContext !== "object" || Array.isArray(aiContext)) {
      return "aiContext must be an object";
    }
    if (JSON.stringify(aiContext).length > MAX_AI_CONTEXT_SERIALIZED_LENGTH) {
      return `aiContext cannot exceed ${thousands(MAX_AI_CONTEXT_SERIALIZED_LENGTH)} characters serialised`;
    }
  }
  if (researchTag !== undefined && researchTag !== null) {
    if (typeof researchTag !== "string" || researchTag.length > MAX_RESEARCH_TAG_LENGTH) {
      return `researchTag must be a string of at most ${thousands(MAX_RESEARCH_TAG_LENGTH)} characters`;
    }
  }
  return null;
}

/**
 * The bound createTask and updateTask measure their free-text fields against
 * before the insert or update, so the bound always measures exactly the value
 * the write stores: title within `MAX_TASK_TITLE_LENGTH`, description within
 * `MAX_TASK_DESCRIPTION_LENGTH`, both trimmed because both routes store the
 * trimmed value; handoffNote within
 * `MAX_TASK_HANDOFF_NOTE_SERIALIZED_LENGTH` characters serialised. A present
 * title or description that is neither a string nor null is refused outright,
 * the way the approvalReason check refuses non-strings, so no `String()`
 * coercion in a route can store past a bound that was never measured. A field
 * the body does not carry is not measured; null passes here as "absent or cleared" (the task routes refuse a null title themselves, since a task needs one).
 * Returns the refusal message the route answers 400 with, or null when every
 * present field passes.
 */
export function validateTaskFieldLengths(body: {
  title?: unknown;
  description?: unknown;
  handoffNote?: unknown;
}): string | null {
  if (body.title !== undefined && body.title !== null && typeof body.title !== "string") {
    return "title must be a string";
  }
  if (typeof body.title === "string" && body.title.trim().length > MAX_TASK_TITLE_LENGTH) {
    return `title must be a string of at most ${thousands(MAX_TASK_TITLE_LENGTH)} characters`;
  }
  if (
    body.description !== undefined &&
    body.description !== null &&
    typeof body.description !== "string"
  ) {
    return "description must be a string";
  }
  if (
    typeof body.description === "string" &&
    body.description.trim().length > MAX_TASK_DESCRIPTION_LENGTH
  ) {
    return `description must be a string of at most ${thousands(MAX_TASK_DESCRIPTION_LENGTH)} characters`;
  }
  if (body.handoffNote !== undefined && body.handoffNote !== null) {
    if (
      JSON.stringify(body.handoffNote).length > MAX_TASK_HANDOFF_NOTE_SERIALIZED_LENGTH
    ) {
      return `handoffNote must serialise to at most ${thousands(MAX_TASK_HANDOFF_NOTE_SERIALIZED_LENGTH)} characters`;
    }
  }
  return null;
}

// Validation middleware factory
export const validate = (schema: Joi.ObjectSchema) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const { error, value } = schema.validate(req.body, {
      abortEarly: false,
      stripUnknown: true
    });

    if (error) {
      return res.status(400).json({
        error: 'Validation failed',
        details: error.details.map(d => ({
          field: d.path.join('.'),
          message: d.message
        }))
      });
    }

    // Replace req.body with validated and sanitized data
    req.body = value;
    next();
  };
};

// Sanitization helpers
export const sanitize = {
  username: (username: string): string => username.toLowerCase().trim(),
  email: (email: string): string => email.toLowerCase().trim(),
  displayName: (displayName: string): string => displayName.trim(),
  roomName: (name: string): string => name.trim(),
  message: (content: string): string => content.trim()
};

// Security validation
export const security = {
  isValidJWT: (token: string): boolean => {
    try {
      return token.split('.').length === 3;
    } catch {
      return false;
    }
  },

  isSafeFilename: (filename: string): boolean => {
    // eslint-disable-next-line no-control-regex -- intentional: reject NUL and control chars (\x00-\x1f) in filenames
    return !/[<>:"/\\|?*\x00-\x1f]/.test(filename);
  },

  isValidEmoji: (emoji: string): boolean => {
    return /^[\u{1F600}-\u{1F64F}]|[\u{1F300}-\u{1F5FF}]|[\u{1F680}-\u{1F6FF}]|[\u{1F1E0}-\u{1F1FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]$/u.test(emoji);
  }
};

/**
 * True when the string holds a UTF-16 surrogate that is not part of a pair.
 * A JSON body can carry one (`"x\ud800y"`), and Prisma cannot serialise it
 * for Postgres, so the request would end in a 500. A query string or a path
 * segment cannot produce one: their percent-decoding either yields well-formed
 * text or fails before the route runs.
 */
export const hasLoneSurrogate = (value: string): boolean =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);

/**
 * True when the string holds anything Postgres refuses to store in text: a NUL
 * character, or a lone surrogate. Both would otherwise reach Prisma and answer
 * 500 (or the socket path's generic send error), so a caller-supplied string
 * that goes into a where clause or a write is refused with a 400 first.
 * A path segment or query string can carry a NUL (`%00`) but never a lone
 * surrogate, so the surrogate half of the check is inert there; it is what
 * catches a JSON body.
 */
export const hasUnstorableCharacter = (value: string): boolean =>
  value.includes('\u0000') || hasLoneSurrogate(value);

/**
 * Cut a string to `limit` UTF-16 units without splitting a surrogate pair:
 * a pair straddling the cut is dropped whole, so the result never holds a
 * lone surrogate Prisma cannot serialise (it is then one character shorter
 * than the bound). A pair that ends exactly at the cut is kept. The writers
 * that cut caller text to the bounds above take their cut here (the plugin
 * module-runtime title and card writer, the sales-workbench /handoff note).
 */
export function truncateSurrogateSafe(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let head = text.slice(0, limit);
  const lastUnit = head.charCodeAt(head.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    head = head.slice(0, -1);
  }
  return head;
}
