package cn.edu.sasu.keycloak;

import jakarta.ws.rs.core.MultivaluedMap;
import org.jboss.logging.Logger;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.Authenticator;
import org.keycloak.events.Details;
import org.keycloak.events.Errors;
import org.keycloak.forms.login.LoginFormsProvider;
import org.keycloak.models.AuthenticatorConfigModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserCredentialModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.sessions.AuthenticationSessionModel;

import java.time.Duration;

/**
 * First factor for the SASU browser flow.
 *
 * <p>Normal password login is deliberately delegated to
 * {@link UserModel#credentialManager()} so Keycloak's built-in credential
 * semantics are preserved. The only extra branch is the one-time claim code:
 * when present, the broker consumes the code and stores the new password;
 * Keycloak still owns the authentication session and the token that follows.</p>
 *
 * <p>This authenticator never creates a token, cookie or user session. It only
 * selects the current user and lets Keycloak continue the configured flow.</p>
 */
public final class SasuLoginAuthenticator implements Authenticator {

    public static final String PROVIDER_ID = "sasu-login";
    private static final String LOGIN_FORM = "login-sasu-login.ftl";
    private static final Logger LOG = Logger.getLogger(SasuLoginAuthenticator.class);

    @Override
    public void authenticate(AuthenticationFlowContext context) {
        if (context.getUser() != null) {
            context.success();
            return;
        }
        context.challenge(context.form().createForm(LOGIN_FORM));
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        MultivaluedMap<String, String> form = context.getHttpRequest().getDecodedFormParameters();
        if (form.containsKey("cancel")) {
            context.cancelLogin();
            return;
        }

        String login = trim(form.getFirst("username"));
        String password = form.getFirst("password");
        String claimCode = trim(form.getFirst("claimCode"));
        String confirmPassword = form.getFirst("confirmPassword");

        if (login == null || login.isEmpty() || password == null || password.isEmpty()) {
            challenge(context, "请输入手机号和密码/认领码", login);
            return;
        }

        UserModel user;
        try {
            user = KeycloakModelUtils.findUserByNameOrEmail(
                context.getSession(),
                context.getRealm(),
                login
            );
        } catch (RuntimeException e) {
            context.failure(AuthenticationFlowError.INTERNAL_ERROR);
            return;
        }
        if (user == null || !user.isEnabled()) {
            context.getEvent().error(Errors.USER_NOT_FOUND);
            challenge(context, "手机号或密码/认领码错误", login);
            return;
        }

        String personId = user.getUsername();
        try {
            if (claimCode != null && !claimCode.isEmpty()) {
                if (!password.equals(confirmPassword)) {
                    challenge(context, "两次输入的密码不一致", login);
                    return;
                }
                try {
                    client(context).claim(login, claimCode, password);
                } catch (SasuBrokerClient.BrokerApiException e) {
                    LOG.warnf(
                        "claim broker failure: status=%d code=%s message=%s",
                        e.getStatus(),
                        e.getCode(),
                        e.getMessage()
                    );
                    if ("WEAK_PASSWORD".equals(e.getCode())
                        || "PASSWORD_TOO_LONG".equals(e.getCode())) {
                        challenge(context, e.getMessage(), login);
                    } else {
                        challenge(context, "手机号或认领码错误", login);
                    }
                    return;
                }
            } else {
                boolean valid = user.credentialManager()
                    .isValid(UserCredentialModel.password(password));
                if (!valid) {
                    context.getEvent().error(Errors.INVALID_USER_CREDENTIALS);
                    challenge(context, "手机号或密码错误", login);
                    return;
                }
            }

            context.setUser(user);
            context.getEvent().detail(Details.USERNAME, personId);
            context.success();
        } catch (SasuBrokerClient.BrokerApiException e) {
            context.failure(AuthenticationFlowError.INTERNAL_ERROR);
        }
    }

    private void challenge(
        AuthenticationFlowContext context,
        String error,
        String login
    ) {
        LoginFormsProvider form = context.form().setError(error);
        if (login != null && !login.isBlank()) {
            form.setAttribute("username", login);
        }
        context.challenge(form.createForm(LOGIN_FORM));
    }

    private SasuBrokerClient client(AuthenticationFlowContext context) {
        AuthenticatorConfigModel config = context.getAuthenticatorConfig();
        if (config == null) {
            throw new IllegalStateException("sasu-login has no configuration");
        }
        String url = config.getConfig().get(SasuUserStorageProviderFactory.BROKER_URL);
        String token = config.getConfig().get(SasuUserStorageProviderFactory.INTERNAL_TOKEN);
        if (url == null || url.isBlank() || token == null || token.isBlank()) {
            throw new IllegalStateException("sasu-login broker config is incomplete");
        }
        return new SasuBrokerClient(url, token, Duration.ofSeconds(5));
    }

    private static String trim(String value) {
        return value == null ? null : value.trim();
    }

    @Override
    public boolean requiresUser() {
        return false;
    }

    @Override
    public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) {
        return true;
    }

    @Override
    public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) {
        // Claim completion happens in this authenticator, not as a post-login action.
    }

    @Override
    public void close() {
        // Stateless authenticator.
    }
}
