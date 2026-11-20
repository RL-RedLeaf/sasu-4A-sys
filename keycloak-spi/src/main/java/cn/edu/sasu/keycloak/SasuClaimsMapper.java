package cn.edu.sasu.keycloak;

import org.keycloak.models.ClientSessionContext;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.ProtocolMapperModel;
import org.keycloak.models.UserSessionModel;
import org.keycloak.protocol.oidc.OIDCLoginProtocol;
import org.keycloak.protocol.oidc.mappers.AbstractOIDCProtocolMapper;
import org.keycloak.protocol.oidc.mappers.OIDCAccessTokenMapper;
import org.keycloak.protocol.oidc.mappers.OIDCIDTokenMapper;
import org.keycloak.protocol.oidc.mappers.UserInfoTokenMapper;
import org.keycloak.provider.ProviderConfigProperty;
import org.keycloak.representations.AccessToken;
import org.keycloak.representations.IDToken;

import java.util.List;

/**
 * Maps the current Keycloak user session to the claims used by downstream
 * applications.
 *
 * <p>The built-in subject mapper uses Keycloak's user id. For SASU that is a
 * federated storage id, not the required lifetime person_id. This mapper
 * deliberately rewrites the subject and must be ordered after the built-in
 * subject mapper. All other SASU claims come from authentication-session notes
 * written by SasuPersonaAuthenticator.</p>
 */
public final class SasuClaimsMapper extends AbstractOIDCProtocolMapper
    implements OIDCAccessTokenMapper, OIDCIDTokenMapper, UserInfoTokenMapper {

    public static final String PROVIDER_ID = "sasu-claims-mapper";

    @Override
    public String getId() {
        return PROVIDER_ID;
    }

    @Override
    public String getDisplayCategory() {
        return "Token mapper";
    }

    @Override
    public String getDisplayType() {
        return "SASU person and persona claims";
    }

    @Override
    public String getHelpText() {
        return "Maps person_id, tenant_id, persona_id, active_persona and current_student_id";
    }

    @Override
    public String getProtocol() {
        return OIDCLoginProtocol.LOGIN_PROTOCOL;
    }

    @Override
    public List<ProviderConfigProperty> getConfigProperties() {
        return List.of();
    }

    @Override
    public int getPriority() {
        return 100;
    }

    @Override
    public AccessToken transformAccessToken(
        AccessToken token,
        ProtocolMapperModel mappingModel,
        KeycloakSession session,
        UserSessionModel userSession,
        ClientSessionContext clientSessionCtx
    ) {
        apply(token, userSession);
        return token;
    }

    @Override
    public IDToken transformIDToken(
        IDToken token,
        ProtocolMapperModel mappingModel,
        KeycloakSession session,
        UserSessionModel userSession,
        ClientSessionContext clientSessionCtx
    ) {
        apply(token, userSession);
        return token;
    }

    @Override
    public AccessToken transformUserInfoToken(
        AccessToken token,
        ProtocolMapperModel mappingModel,
        KeycloakSession session,
        UserSessionModel userSession,
        ClientSessionContext clientSessionCtx
    ) {
        apply(token, userSession);
        return token;
    }

    private void apply(IDToken token, UserSessionModel userSession) {
        if (userSession == null || userSession.getUser() == null) {
            return;
        }
        String personId = userSession.getUser().getUsername();
        if (personId != null && !personId.isBlank()) {
            token.setSubject(personId);
            token.getOtherClaims().put("person_id", personId);
        }
        // Keycloak sets sid in TokenManager.initToken(); set it here as well so
        // ID tokens, access tokens and user-info responses stay consistent even
        // if a future Keycloak version changes that call order.
        token.setSessionId(userSession.getId());
        copyNote(token, userSession, "tenant_id");
        copyNote(token, userSession, "persona_id");
        copyNote(token, userSession, "active_persona");
        copyNote(token, userSession, "active_persona", "persona_type");
        copyNote(token, userSession, "current_student_id");
        copyLongNote(token, userSession, "auth_epoch");
    }

    private void copyNote(IDToken token, UserSessionModel userSession, String claim) {
        copyNote(token, userSession, claim, claim);
    }

    private void copyNote(
        IDToken token,
        UserSessionModel userSession,
        String note,
        String claim
    ) {
        String value = userSession.getNote(note);
        if (value != null && !value.isBlank()) {
            token.getOtherClaims().put(claim, value);
        }
    }

    private void copyLongNote(IDToken token, UserSessionModel userSession, String claim) {
        String value = userSession.getNote(claim);
        if (value != null && !value.isBlank()) {
            try {
                token.getOtherClaims().put(claim, Long.parseLong(value));
            } catch (NumberFormatException ignored) {
                // Do not emit a malformed auth_epoch; the broker will fail closed.
            }
        }
    }
}
