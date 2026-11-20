package cn.edu.sasu.keycloak;

import org.keycloak.Config;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.models.AuthenticationExecutionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.provider.ProviderConfigProperty;
import org.keycloak.provider.ProviderConfigurationBuilder;

import java.util.List;

public final class SasuLoginAuthenticatorFactory implements AuthenticatorFactory {

    private static final SasuLoginAuthenticator SINGLETON = new SasuLoginAuthenticator();

    @Override
    public String getId() {
        return SasuLoginAuthenticator.PROVIDER_ID;
    }

    @Override
    public String getDisplayType() {
        return "SASU phone/password or one-time claim code";
    }

    @Override
    public String getReferenceCategory() {
        return "sasu";
    }

    @Override
    public boolean isConfigurable() {
        return true;
    }

    @Override
    public AuthenticationExecutionModel.Requirement[] getRequirementChoices() {
        return REQUIREMENT_CHOICES;
    }

    @Override
    public boolean isUserSetupAllowed() {
        return false;
    }

    @Override
    public String getHelpText() {
        return "Phone + password for normal login; phone + one-time claim code + new password for first login";
    }

    @Override
    public List<ProviderConfigProperty> getConfigProperties() {
        return ProviderConfigurationBuilder.create()
            .property()
            .name(SasuUserStorageProviderFactory.BROKER_URL)
            .label("SASU broker URL")
            .type(ProviderConfigProperty.STRING_TYPE)
            .defaultValue("http://sasu-broker:8080")
            .add()
            .property()
            .name(SasuUserStorageProviderFactory.INTERNAL_TOKEN)
            .label("Internal API token")
            .type(ProviderConfigProperty.PASSWORD)
            .secret(true)
            .add()
            .build();
    }

    @Override
    public Authenticator create(KeycloakSession session) {
        return SINGLETON;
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
