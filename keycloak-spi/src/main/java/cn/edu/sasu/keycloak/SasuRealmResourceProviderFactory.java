package cn.edu.sasu.keycloak;

import org.keycloak.Config;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.services.resource.RealmResourceProvider;
import org.keycloak.services.resource.RealmResourceProviderFactory;

public final class SasuRealmResourceProviderFactory implements RealmResourceProviderFactory {

    public static final String PROVIDER_ID = "sasu";

    @Override
    public String getId() {
        return PROVIDER_ID;
    }

    @Override
    public RealmResourceProvider create(KeycloakSession session) {
        return new SasuRealmResourceProvider(session);
    }

    @Override
    public void init(Config.Scope config) {
        // No global configuration.
    }

    @Override
    public void postInit(KeycloakSessionFactory factory) {
        // No cross-provider initialization.
    }

    @Override
    public void close() {
        // Stateless factory.
    }
}
