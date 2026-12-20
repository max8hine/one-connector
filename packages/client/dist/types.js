export class OneConnectorError extends Error {
    status;
    code;
    retryAfterSeconds;
    constructor(message, options) {
        super(message);
        this.name = "OneConnectorError";
        this.status = options.status;
        this.code = options.code;
        this.retryAfterSeconds = options.retryAfterSeconds;
    }
    get isSessionNotFound() {
        return (this.status === 404 || this.code === "SESSION_NOT_FOUND" || this.code === "SESSION_EXPIRED");
    }
    get isSessionBusy() {
        return this.status === 409 || this.code === "SESSION_BUSY";
    }
    get isRateLimited() {
        return this.status === 429 || this.code === "RATE_LIMITED" || this.code === "BUSY";
    }
}
//# sourceMappingURL=types.js.map