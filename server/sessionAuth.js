export function establishLoginSession(req, user, authMethod) {
    return new Promise((resolve, reject) => {
        req.logIn(user, { session: true }, (error) => {
            if (error) {
                return reject(error);
            }
            req.session.userId = String(user.id);
            req.session.authenticated = true;
            req.session.authMethod = authMethod;
            req.session.username = user.username;
            delete req.session.userid;
            delete req.session.audit_id;
            delete req.session.url;
            req.session.save((saveError) => {
                if (saveError) {
                    return reject(saveError);
                }
                return resolve();
            });
        });
    });
}
