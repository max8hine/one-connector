export class OneConnectorError extends Error {
    status;
    code;
    type;
    param;
    retryAfterSeconds;
    constructor(message, options) {
        super(message);
        this.name = "OneConnectorError";
        this.status = options.status;
        this.code = options.code;
        this.type = options.type;
        this.param = options.param;
        this.retryAfterSeconds = options.retryAfterSeconds;
    }
    get isNotFound() {
        return (this.status === 404 ||
            this.code === "session_not_found" ||
            this.code === "conversation_not_found" ||
            this.code === "model_not_found");
    }
    get isSessionBusy() {
        return this.status === 409 || this.code === "session_busy";
    }
    get isRateLimited() {
        return this.status === 429 || this.code === "rate_limit_exceeded" || this.code === "busy";
    }
}
//# sourceMappingURL=types.js.map