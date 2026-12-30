import { CanActivate, ExecutionContext, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";

const MIN_WORKER_KEY_LENGTH = 32;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function notFound(): never {
  throw new NotFoundException({ code: "NOT_FOUND", message: "Not Found" });
}

@Injectable()
export class WorkerAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.headers["x-forwarded-for"] !== undefined) {
      notFound();
    }
    const configured = process.env.TICKET_WORKER_KEY;
    if (typeof configured !== "string" || configured.length < MIN_WORKER_KEY_LENGTH) {
      notFound();
    }
    const providedRaw = request.headers["x-worker-key"];
    const provided = Array.isArray(providedRaw) ? providedRaw[0] : providedRaw;
    if (typeof provided !== "string" || provided.length === 0) {
      notFound();
    }
    const expectedDigest = sha256(configured);
    const providedDigest = sha256(provided);
    if (!timingSafeEqual(expectedDigest, providedDigest)) {
      notFound();
    }
    return true;
  }
}
