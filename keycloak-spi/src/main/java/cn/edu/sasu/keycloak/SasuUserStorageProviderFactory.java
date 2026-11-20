package cn.edu.sasu.keycloak;

import org.keycloak.component.ComponentModel;
import org.keycloak.component.ComponentValidationException;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.provider.ProviderConfigProperty;
import org.keycloak.provider.ProviderConfigurationBuilder;
import org.keycloak.storage.UserStorageProviderFactory;

import java.time.Duration;
import java.util.List;

public final class SasuUserStorageProviderFactory
    implements UserStorageProviderFactory<SasuUserStorageProvider> {

    public static final String PROVIDER_ID = "sasu-broker";
    public static final String BROKER_URL = "brokerUrl";
    public static final String INTERNAL_TOKEN = "internalToken";
    public static final String TIMEOUT_SECONDS = "timeoutSeconds";

    @Override
    public String getId() {
        return PROVIDER_ID;
    }

    @Override
    public String getHelpText() {
        return "Read-only SASU person directory and password validation through sasu-broker";
    }

    @Override
    public List<ProviderConfigProperty> getConfigProperties() {
        return ProviderConfigurationBuilder.create()
            .property()
            .name(BROKER_URL)
            .label("SASU broker URL")
            .type(ProviderConfigProperty.STRING_TYPE)
            .defaultValue("http://sasu-broker:8080")
            .add()
            .property()
            .name(INTERNAL_TOKEN)
            .label("Internal API token")
            .type(ProviderConfigProperty.PASSWORD)
            .secret(true)
            .add()
            .property()
            .name(TIMEOUT_SECONDS)
            .label("Timeout (seconds)")
            .type(ProviderConfigProperty.STRING_TYPE)
            .defaultValue("5")
            .add()
            .build();
    }

    @Override
    public void validateConfiguration(
        KeycloakSession session,
        RealmModel realm,
        ComponentModel config
    ) throws ComponentValidationException {
        String url = config.get(BROKER_URL);
        String token = config.get(INTERNAL_TOKEN);
        if (url == null || url.isBlank()) {
            throw new ComponentValidationException("brokerUrl is required");
        }
        if (token == null || token.length() < 32) {
            throw new ComponentValidationException("internalToken must be at least 32 characters");
        }
    }

    @Override
    public SasuUserStorageProvider create(KeycloakSession session, ComponentModel model) {
        String url = model.get(BROKER_URL);
        String token = model.get(INTERNAL_TOKEN);
        String timeoutValue = model.get(TIMEOUT_SECONDS);
        long timeoutSeconds = 5;
        try {
            if (timeoutValue != null && !timeoutValue.isBlank()) {
                timeoutSeconds = Math.max(1, Long.parseLong(timeoutValue));
            }
        } catch (NumberFormatException ignored) {
            timeoutSeconds = 5;
        }
        return new SasuUserStorageProvider(
            session,
            model,
            new SasuBrokerClient(url, token, Duration.ofSeconds(timeoutSeconds))
        );
    }
}
