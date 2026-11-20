package cn.edu.sasu.keycloak;

import jakarta.ws.rs.core.MultivaluedMap;
import org.jboss.logging.Logger;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.events.Details;
import org.keycloak.models.AuthenticatorConfigModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;

import java.time.Duration;
import java.util.Map;

/**
 * Selects a user from a one-time login ticket issued after an external
 * identity source has already resolved the person.
 *
 * <p>The ticket is opaque and source-neutral. This authenticator never trusts
 * a person_id or tenant_id from browser parameters: only the broker may
 * redeem the ticket and return the identity. Keycloak still owns the
 * authentication session and token issuance.</p>
 */
public final class SasuTicketAuthenticator implements Authenticator {

    public static final String PROVIDER_ID = "sasu-ticket";
    private static final String TICKET_PARAM = "sasu_ticket";
    private static final String LOGIN_FORM = "login-sasu-login.ftl";
    private static final Logger LOG = Logger.getLogger(SasuTicketAuthenticator.class);

    @Override
    public void authenticate(AuthenticationFlowContext context) {
        if (context.getUser() != null) {
            context.success();
            return;
        }

        String ticket = ticket(context.getHttpRequest().getUri().getQueryParameters());
        if (ticket == null) {
            // No ticket: let the normal password / claim-code step run.
            context.success();
            return;
        }

        try {
            SasuBrokerClient.RedeemTicketResponse redeemed = client(context).redeemLoginTicket(ticket);
            UserModel user = resolveUser(context, redeemed.personId);
            if (user == null || !user.isEnabled()) {
                challenge(context);
                return;
            }
            context.setUser(user);
            context.getEvent().detail(Details.USERNAME, redeemed.personId);
            context.success();
        } catch (SasuBrokerClient.BrokerApiException e) {
            LOG.warnf(
                "login ticket redemption failed: status=%d code=%s",
                e.getStatus(),
                e.getCode()
            );
            challenge(context);
        } catch (RuntimeException e) {
            LOG.warnf("login ticket redemption failed: %s", e.getClass().getSimpleName());
            challenge(context);
        }
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        // This step does not render its own form action.
        context.success();
    }

    private UserModel resolveUser(AuthenticationFlowContext context, String personId) {
        KeycloakSession session = context.getSession();
        RealmModel realm = context.getRealm();
        UserModel user = session.users().getUserByUsername(realm, personId);
        if (user != null) return user;

        return session.users()
            .searchForUserStream(
                realm,
                Map.of(
                    UserModel.USERNAME, personId,
                    UserModel.EXACT, "true"
                ),
                0,
                1
            )
            .findFirst()
            .orElse(null);
    }

    private void challenge(AuthenticationFlowContext context) {
        context.challenge(
            context.form()
                .setError("登录票证无效或已过期，请重新发起登录")
                .createForm(LOGIN_FORM)
        );
    }

    private static String ticket(MultivaluedMap<String, String> query) {
        if (query == null) return null;
        String value = query.getFirst(TICKET_PARAM);
        if (value == null || value.isBlank()) return null;
        return value.trim();
    }

    private SasuBrokerClient client(AuthenticationFlowContext context) {
        AuthenticatorConfigModel config = context.getAuthenticatorConfig();
        if (config == null) {
            throw new IllegalStateException("sasu-ticket has no configuration");
        }
        String url = config.getConfig().get(SasuUserStorageProviderFactory.BROKER_URL);
        String token = config.getConfig().get(SasuUserStorageProviderFactory.INTERNAL_TOKEN);
        if (url == null || url.isBlank() || token == null || token.isBlank()) {
            throw new IllegalStateException("sasu-ticket broker config is incomplete");
        }
        return new SasuBrokerClient(url, token, Duration.ofSeconds(5));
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
        // Persona selection is handled by the next configured authenticator.
    }

    @Override
    public void close() {
        // Stateless authenticator.
    }
}
