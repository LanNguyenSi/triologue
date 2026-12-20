import winston from 'winston';

const logFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.printf(({ level, message, timestamp, stack }) => {
    return `${timestamp} [${level.toUpperCase()}]: ${stack || message}`;
  })
);

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: logFormat,
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        logFormat
      )
    }),
    new winston.transports.File({
      filename: 'logs/error.log',
      level: 'error',
      maxsize: 10000000, // 10MB
      maxFiles: 5,
      // Tailable rotation: the newest lines always land in logs/error.log and
      // the older ones roll to error1.log..error4.log. Without it winston
      // writes to the highest-numbered file instead, so the newest lines leave
      // error.log, and once the directory survives a restart the file count
      // can grow past maxFiles.
      tailable: true,
    }),
    new winston.transports.File({
      filename: 'logs/combined.log',
      maxsize: 10000000, // 10MB
      maxFiles: 5,
      // Same tailable bound as the error transport (see above).
      tailable: true,
    })
  ]
});