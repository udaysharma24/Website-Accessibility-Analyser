export function methodNotAllowed(allowedMethod, message) {
    return (_req, res) => {
        res.set("Allow", allowedMethod);
        return res.status(405).json({
            code: "METHOD_NOT_ALLOWED",
            message
        });
    };
}
