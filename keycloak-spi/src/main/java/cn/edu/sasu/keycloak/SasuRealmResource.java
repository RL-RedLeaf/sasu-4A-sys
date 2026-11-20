package cn.edu.sasu.keycloak;

import jakarta.ws.rs.Consumes;
import jakarta.ws.rs.InternalServerErrorException;
import jakarta.ws.rs.NotAuthorizedException;
import jakarta.ws.rs.OPTIONS;
import jakarta.ws.rs.POST;
import jakarta.ws.rs.Path;
import jakarta.ws.rs.Produces;
import jakarta.ws.rs.core.MediaType;
import jakarta.ws.rs.core.Response;
import org.keycloak.component.ComponentModel;
import org.keycloak.models.ClientModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserSessionModel;
import org.keycloak.services.cors.Cors;
import org.keycloak.services.managers.AppAuthManager;
import org.keycloak.services.managers.AuthenticationManager;
import org.keycloak.storage.UserStorageProvider;
import org.keycloak.representations.AccessToken;

import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Post-login persona and child switch.
 *
 * <p>Keycloak's user session is the source of truth. The endpoint updates the
 * user-session notes that SasuClaimsMapper reads; it does not mint a token and
 * does not maintain a broker-side session. The client must use its refresh
 * token (or a new authorization request) to obtain the next access token.</p>
 *
 * <p>Already-issued access tokens remain cryptographically valid until their
 * normal expiry. That residual is bounded by the realm/client access TTL, which
 * must stay at or below 300 seconds.</p>
 */
public final class SasuRealmResource {

    private final KeycloakSession session;

    public SasuRealmResource(KeycloakSession session) {
        this.session = session;
    }

    @OPTIONS
    @Path("switch-persona")
    public Response switchPersonaPreflight() {
        return Cors.builder().auth().preflight().add(Response.ok());
    }

    @POST
    @Path("switch-persona")
    @Consumes(MediaType.APPLICATION_JSON)
    @Produces(MediaType.APPLICATION_JSON)
    public Response switchPersona(SwitchPersonaRequest request) {
        AuthenticationManager.AuthResult auth =
            new AppAuthManager.BearerTokenAuthenticator(session).authenticate();
        if (auth == null || auth.getUser() == null || auth.getSession() == null) {
            throw new NotAuthorizedException("Bearer");
        }
        AccessToken token = auth.getToken();
        ClientModel client = session.getContext().getRealm()
            .getClientByClientId(token.getIssuedFor());
        if (request == null || request.personaId == null || request.personaId.isBlank()) {
            return error(Response.Status.BAD_REQUEST, "personaId is required", token, client);
        }

        String personId = auth.getUser().getUsername();
        if (personId == null || personId.isBlank()
            || !personId.equals(token.getSubject())) {
            return error(
                Response.Status.FORBIDDEN,
                "token subject is not person_id",
                token,
                client
            );
        }

        SasuBrokerClient.ResolveResponse selection;
        try {
            selection = brokerClient().resolve(
                personId,
                request.personaId,
                blankToNull(request.studentId)
            );
        } catch (SasuBrokerClient.BrokerApiException e) {
            return error(statusFor(e.getStatus()), e.getMessage(), token, client);
        }

        UserSessionModel userSession = auth.getSession();
        userSession.setNote("tenant_id", selection.tenantId);
        userSession.setNote("persona_id", selection.persona.personaId);
        userSession.setNote("active_persona", selection.persona.type);
        userSession.setNote("auth_epoch", Long.toString(selection.authEpoch));
        if (selection.currentStudentId != null && !selection.currentStudentId.isBlank()) {
            userSession.setNote("current_student_id", selection.currentStudentId);
        } else {
            userSession.removeNote("current_student_id");
        }

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("personId", selection.personId);
        body.put("personaId", selection.persona.personaId);
        body.put("activePersona", selection.persona.type);
        body.put("currentStudentId", selection.currentStudentId);
        body.put("residualSeconds", realmAccessTtlSeconds());
        body.put("next", "refresh_token");

        Response.ResponseBuilder builder = Response.ok(body)
            .header("Cache-Control", "no-store");
        return cors(builder, token, client);
    }

    private SasuBrokerClient brokerClient() {
        RealmModel realm = session.getContext().getRealm();
        ComponentModel component = realm.getStorageProviders(UserStorageProvider.class)
            .filter(candidate ->
                SasuUserStorageProviderFactory.PROVIDER_ID.equals(candidate.getProviderId()))
            .findFirst()
            .orElseThrow(() ->
                new InternalServerErrorException("sasu-broker user storage is not configured"));

        String url = component.get(SasuUserStorageProviderFactory.BROKER_URL);
        String token = component.get(SasuUserStorageProviderFactory.INTERNAL_TOKEN);
        String timeout = component.get(SasuUserStorageProviderFactory.TIMEOUT_SECONDS);
        if (url == null || url.isBlank() || token == null || token.isBlank()) {
            throw new InternalServerErrorException("sasu-broker configuration is incomplete");
        }
        long seconds = 5;
        try {
            if (timeout != null && !timeout.isBlank()) {
                seconds = Math.max(1, Long.parseLong(timeout));
            }
        } catch (NumberFormatException ignored) {
            seconds = 5;
        }
        return new SasuBrokerClient(url, token, Duration.ofSeconds(seconds));
    }

    private int realmAccessTtlSeconds() {
        return Math.min(300, session.getContext().getRealm().getAccessTokenLifespan());
    }

    private Response error(
        Response.Status status,
        String message,
        AccessToken token,
        ClientModel client
    ) {
        Response.ResponseBuilder builder = Response.status(status)
            .type(MediaType.APPLICATION_JSON)
            .entity(Map.of("error", message))
            .header("Cache-Control", "no-store");
        return cors(builder, token, client);
    }

    private Response cors(
        Response.ResponseBuilder builder,
        AccessToken token,
        ClientModel client
    ) {
        Cors cors = Cors.builder().auth();
        if (client != null) {
            cors.allowedOrigins(session, client);
        } else if (token != null) {
            cors.allowedOrigins(token);
        }
        return cors.add(builder);
    }

    private static Response.Status statusFor(int status) {
        Response.Status resolved = Response.Status.fromStatusCode(status);
        return resolved == null ? Response.Status.INTERNAL_SERVER_ERROR : resolved;
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    public static final class SwitchPersonaRequest {
        public String personaId;
        public String studentId;
    }
}
