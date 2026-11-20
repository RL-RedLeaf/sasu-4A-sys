package cn.edu.sasu.keycloak;

import org.keycloak.models.KeycloakSession;
import org.keycloak.services.resource.RealmResourceProvider;

/**
 * Public realm extension mounted at /realms/{realm}/sasu/.
 *
 * <p>The only endpoint currently exposed is the post-login persona/child
 * switch. It writes to the existing Keycloak user session; it does not create
 * a second session or issue tokens.</p>
 */
public final class SasuRealmResourceProvider implements RealmResourceProvider {

    private final KeycloakSession session;

    public SasuRealmResourceProvider(KeycloakSession session) {
        this.session = session;
    }

    @Override
    public Object getResource() {
        return new SasuRealmResource(session);
    }

    @Override
    public void close() {
        // Session is owned by Keycloak.
    }
}
