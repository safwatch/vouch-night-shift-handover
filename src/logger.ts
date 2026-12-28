export type LogLevel = "info" | "warn" | "error";

export interface LogFields {
  requestId: string;
  hotelId?: string;
  hotelName?: string;
  morningDate?: string;
  timezone?: string;
  [key: string]: unknown;
}

export interface LogEntry extends LogFields {
  timestamp: string;
  level: LogLevel;
  event: string;
}

export interface Logger {
  info(event: string, fields: LogFields): void;
  warn(event: string, fields: LogFields): void;
  error(event: string, fields: LogFields): void;
}

export function createJsonLogger(sink?: (entry: LogEntry) => void): Logger {
  const emit = (level: LogLevel, event: string, fields: LogFields) => {
    const entry: LogEntry = {
      ...fields,
      timestamp: new Date().toISOString(),
      level,
      event,
    };
    if (sink) {
      sink(entry);
      return;
    }
    const line = JSON.stringify(entry);
    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  };

  return {
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}
