import { Router, Request, Response } from "express";
import multer from "multer";
import path from "path";
import crypto from "crypto";
import fs from "fs";
import { MessageType, AttachmentType } from "@prisma/client";
import { authenticate } from "../middleware/auth";
import prisma from "../lib/prisma";
import { UPLOAD_DIR } from "../lib/uploadDir";
import { logger } from "../utils/logger";
import { stripControlChars } from "../utils/sanitizeFilename";
import { createMentionInboxItems } from "../services/inboxService";
import { applyMentionQuota } from "../services/mentionQuota";
import {
  getLinkedProjectStatus,
  isRoomWriteBlocked,
} from "../utils/projectRoomPolicy";
import { pluginManager } from "../plugins/manager";
import {
  isAllowedUploadMimeType,
  isImageUploadMimeType,
} from "../utils/uploadMimeTypes";
import { messageSchemas } from "../utils/validation";

const router = Router();

export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(stripControlChars(file.originalname)).toLowerCase();
    const safeName = crypto.randomUUID() + ext;
    cb(null, safeName);
  },
});

const fileFilter = (
  _req: Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback,
) => {
  if (isAllowedUploadMimeType(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error(`File type ${file.mimetype} is not allowed`));
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_FILE_SIZE },
});

router.post("/", authenticate, (req: Request, res: Response) => {
  upload.single("file")(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ error: "File too large (max 10 MB)" });
      }
      return res.status(400).json({ error: err.message });
    }
    if (err) {
      return res.status(400).json({ error: err.message });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ error: "No file provided" });
    }

    const roomId = req.body.roomId;
    if (!roomId) {
      fs.unlinkSync(file.path);
      return res.status(400).json({ error: "roomId is required" });
    }

    // The caption becomes Message.content, so it is bounded by the shared
    // messageSchemas.create limit before anything is read or written. A
    // repeated multipart `caption` field arrives as an array, and a bracket
    // notation as an object: neither can go to Prisma, so a non-string is
    // refused. Absent, empty and blank captions keep the stored fallback
    // (`|| ""`) below: a blank caption is stored as given, as before.
    const caption = req.body.caption;
    if (caption !== undefined && caption !== "") {
      if (typeof caption !== "string") {
        fs.unlinkSync(file.path);
        return res.status(400).json({ error: "caption must be a string" });
      }
      const captionError = messageSchemas.create.validate({ content: caption }).error;
      if (captionError) {
        fs.unlinkSync(file.path);
        return res.status(400).json({ error: captionError.details[0].message });
      }
    }

    try {
      const participation = await prisma.roomParticipant.findUnique({
        where: {
          userId_roomId: { userId: req.user!.id, roomId },
        },
      });

      if (!participation) {
        fs.unlinkSync(file.path);
        return res.status(403).json({ error: "Not a member of this room" });
      }

      const linkedProjectStatus = await getLinkedProjectStatus(prisma, roomId);
      if (isRoomWriteBlocked(linkedProjectStatus)) {
        fs.unlinkSync(file.path);
        return res.status(403).json({
          error: "Messages are disabled because the linked project is closed.",
        });
      }

      // A caption with a billable agent mention costs one credit, as a chat
      // message does; a spent daily limit refuses the upload.
      const quota = await applyMentionQuota(prisma, {
        senderId: req.user!.id,
        senderUserType: req.user!.userType,
        roomId,
        content: req.body.caption || "",
      });
      if (!quota.allowed) {
        fs.unlinkSync(file.path);
        return res.status(429).json({
          error: `Daily mention limit reached (${quota.current}/${quota.limit}). Resets at midnight UTC.`,
          current: quota.current,
          limit: quota.limit,
        });
      }

      const isImage = isImageUploadMimeType(file.mimetype);
      const attachmentType = isImage ? "IMAGE" : "DOCUMENT";
      const messageType = isImage ? "IMAGE" : "FILE";
      const fileUrl = `/uploads/${file.filename}`;

      // message-writer: bounded here (the caption check above applies the shared message bound)
      const message = await prisma.message.create({
        data: {
          content: req.body.caption || "",
          senderId: req.user!.id,
          roomId,
          messageType: messageType as MessageType,
          attachments: {
            create: {
              filename: stripControlChars(file.originalname),
              url: fileUrl,
              mimeType: file.mimetype,
              size: file.size,
              type: attachmentType as AttachmentType,
            },
          },
        },
        include: {
          sender: {
            select: {
              id: true,
              username: true,
              displayName: true,
              userType: true,
              avatar: true,
            },
          },
          attachments: true,
          reactions: true,
        },
      });

      await prisma.room.update({
        where: { id: roomId },
        data: {
          lastActivity: new Date(),
          messageCount: { increment: 1 },
        },
      });

      const io = req.app.get("io");
      if (io) {
        io.to(roomId).emit("message:new", message);
      }
      await pluginManager.emit("message.created", {
        messageId: message.id,
        roomId,
        senderId: req.user!.id,
        source: "upload",
        messageType: message.messageType,
      });
      await createMentionInboxItems({
        roomId,
        actorId: req.user!.id,
        content: req.body.caption || "",
        messageId: message.id,
        io,
      }).catch((error) => logger.warn(`Failed to create mention inbox items (upload): ${error}`));

      logger.info(
        `File uploaded: ${stripControlChars(file.originalname)} (${file.size} bytes) by ${req.user!.username}`,
      );

      res.json({
        message,
        attachment: message.attachments[0],
        ...(quota.warning ? { mentionWarning: quota.warning } : {}),
      });
    } catch (error) {
      logger.error("Upload failed:", error);
      fs.unlinkSync(file.path);
      res.status(500).json({ error: "Upload failed" });
    }
  });
});

export { router as uploadRoutes };
