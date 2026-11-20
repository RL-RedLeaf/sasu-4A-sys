package cn.edu.sasu.keycloak;

import jakarta.ws.rs.core.MultivaluedMap;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.Authenticator;
import org.keycloak.models.AuthenticatorConfigModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.sessions.AuthenticationSessionModel;

import java.time.Duration;
import java.util.List;

/**
 * Runs after the first factor (phone/password or DingTalk broker handoff).
 *
 * <p>If the person has more than one persona, the user must choose one. A
 * guardian must also choose the current child when there is more than one.
 * The result is written to Keycloak authentication-session notes; it is never
 * stored as broker-side authority.</p>
 */
public final class SasuPersonaAuthenticator implements Authenticator {

    public static final String PROVIDER_ID = "sasu-persona-selector";
    private static final String PERSONA_FORM = "login-sasu-persona.ftl";
    private static final String CHILD_FORM = "login-sasu-child.ftl";

    @Override
    public void authenticate(AuthenticationFlowContext context) {
        UserModel user = context.getUser();
        if (user == null) {
            context.attempted();
            return;
        }

        try {
            SasuBrokerClient client = client(context);
            List<SasuBrokerClient.PersonaDto> personas = client.personas(user.getUsername());
            if (personas.isEmpty()) {
                context.failure(AuthenticationFlowError.INVALID_USER);
                return;
            }
            if (personas.size() == 1) {
                try {
                    continueWithPersona(context, client, user.getUsername(), personas.get(0), null);
                } catch (SasuBrokerClient.BrokerApiException e) {
                    if ("STUDENT_SELECTION_REQUIRED".equals(e.getCode())) {
                        challengeChildren(context, client, user.getUsername(), personas.get(0).personaId);
                        return;
                    }
                    context.failure(AuthenticationFlowError.INVALID_USER);
                }
                return;
            }
            context.challenge(
                context.form()
                    .setAttribute("personas", personas)
                    .createForm(PERSONA_FORM)
            );
        } catch (SasuBrokerClient.BrokerApiException e) {
            context.failure(AuthenticationFlowError.INTERNAL_ERROR);
        }
    }

    @Override
    public void action(AuthenticationFlowContext context) {
        MultivaluedMap<String, String> form = context.getHttpRequest().getDecodedFormParameters();
        String personaId = value(form, "personaId");
        String studentId = value(form, "studentId");
        UserModel user = context.getUser();
        if (user == null) {
            context.failure(AuthenticationFlowError.INVALID_USER);
            return;
        }
        if (personaId == null || personaId.isBlank()) {
            context.challenge(context.form().setError("请选择身份").createForm(PERSONA_FORM));
            return;
        }

        try {
            SasuBrokerClient client = client(context);
            try {
                continueWithPersona(
                    context,
                    client,
                    user.getUsername(),
                    persona(personaId),
                    blankToNull(studentId)
                );
            } catch (SasuBrokerClient.BrokerApiException e) {
                if ("STUDENT_SELECTION_REQUIRED".equals(e.getCode())) {
                    challengeChildren(context, client, user.getUsername(), personaId);
                    return;
                }
                context.failure(AuthenticationFlowError.INVALID_USER);
            }
        } catch (SasuBrokerClient.BrokerApiException e) {
            context.failure(AuthenticationFlowError.INTERNAL_ERROR);
        }
    }

    private void continueWithPersona(
        AuthenticationFlowContext context,
        SasuBrokerClient client,
        String personId,
        SasuBrokerClient.PersonaDto persona,
        String studentId
    ) {
        SasuBrokerClient.ResolveResponse selection = client.resolve(
            personId,
            persona.personaId,
            studentId
        );
        writeNotes(context, selection);
        context.success();
    }

    private void challengeChildren(
        AuthenticationFlowContext context,
        SasuBrokerClient client,
        String personId,
        String personaId
    ) {
        List<SasuBrokerClient.ChildDto> children = client.children(personId, personaId, null);
        if (children.isEmpty()) {
            context.failure(AuthenticationFlowError.INVALID_USER);
            return;
        }
        if (children.size() == 1) {
            continueWithPersona(context, client, personId, persona(personaId), children.get(0).studentId);
            return;
        }
        context.challenge(
            context.form()
                .setAttribute("children", children)
                .setAttribute("personaId", personaId)
                .createForm(CHILD_FORM)
        );
    }

    private void writeNotes(
        AuthenticationFlowContext context,
        SasuBrokerClient.ResolveResponse selection
    ) {
        AuthenticationSessionModel authSession = context.getAuthenticationSession();
        authSession.clearUserSessionNotes();
        authSession.setUserSessionNote("tenant_id", selection.tenantId);
        authSession.setUserSessionNote("persona_id", selection.persona.personaId);
        authSession.setUserSessionNote("active_persona", selection.persona.type);
        if (selection.currentStudentId != null && !selection.currentStudentId.isBlank()) {
            authSession.setUserSessionNote("current_student_id", selection.currentStudentId);
        }
        authSession.setUserSessionNote("auth_epoch", Long.toString(selection.authEpoch));
    }

    private SasuBrokerClient client(AuthenticationFlowContext context) {
        AuthenticatorConfigModel config = context.getAuthenticatorConfig();
        if (config == null) {
            throw new IllegalStateException("sasu-persona-selector has no configuration");
        }
        String url = config.getConfig().get("brokerUrl");
        String token = config.getConfig().get("internalToken");
        if (url == null || token == null) {
            throw new IllegalStateException("sasu-persona-selector broker config is incomplete");
        }
        return new SasuBrokerClient(url, token, Duration.ofSeconds(5));
    }

    private static SasuBrokerClient.PersonaDto persona(String personaId) {
        SasuBrokerClient.PersonaDto persona = new SasuBrokerClient.PersonaDto();
        persona.personaId = personaId;
        return persona;
    }

    private static String value(MultivaluedMap<String, String> form, String key) {
        String first = form.getFirst(key);
        return first == null ? null : first.trim();
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    @Override
    public boolean requiresUser() {
        return true;
    }

    @Override
    public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) {
        return true;
    }

    @Override
    public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) {
        // The next step is selected from the current broker directory, not a static action.
    }

    @Override
    public void close() {
        // Stateless authenticator.
    }
}
