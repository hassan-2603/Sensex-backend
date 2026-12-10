export class ZebuApiError extends Error {
    code;
    raw;
    constructor(message, code, raw) {
        super(message);
        this.code = code;
        this.raw = raw;
        this.name = 'ZebuApiError';
    }
}
//# sourceMappingURL=types.js.map