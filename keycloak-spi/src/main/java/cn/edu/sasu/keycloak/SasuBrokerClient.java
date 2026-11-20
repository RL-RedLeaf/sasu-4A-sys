package cn.edu.sasu.keycloak;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import org.keycloak.util.JsonSerialization;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

/**
 * Thin, non-authoritative adapter to the sasu-broker internal directory API.
 *
 * <p>No token is created here. Passwords and phone numbers are sent only over
 * the service-to-service channel and are never logged by this client.</p>
 */
public final class SasuBrokerClient {

    public static final class BrokerApiException extends RuntimeException {
        private final int status;
        private final String code;

        public BrokerApiException(int status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code;
        }

        public int getStatus() {
            return status;
        }

        public String getCode() {
            return code;
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class UserEnvelope {
        public UserDto user;
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class UserDto {
        public String personId;
        public String username;
        public String tenantId;
        public long authEpoch;
        public boolean enabled;
        public List<PersonaDto> personas = new ArrayList<>();
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class PersonaDto {
        public String personaId;
        public String type;
        public String displayLabel;

        public String getPersonaId() {
            return personaId;
        }

        public String getType() {
            return type;
        }

        public String getDisplayLabel() {
            return displayLabel;
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class PersonasEnvelope {
        public List<PersonaDto> personas = new ArrayList<>();
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class ResolveResponse {
        public String personId;
        public String tenantId;
        public long authEpoch;
        public PersonaDto persona;
        public String currentStudentId;
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class ChildDto {
        public String studentId;
        public String displayName;
        public String classLabel;
        public boolean current;

        public String getStudentId() {
            return studentId;
        }

        public String getDisplayName() {
            return displayName;
        }

        public String getClassLabel() {
            return classLabel;
        }

        public boolean isCurrent() {
            return current;
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class ChildrenEnvelope {
        public List<ChildDto> children = new ArrayList<>();
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class VerifyResponse {
        public boolean valid;
        public String personId;
        public List<PersonaDto> personas = new ArrayList<>();
    }

    public static final class ClaimRequest {
        public String phone;
        public String claimCode;
        public String password;
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class ClaimResponse {
        public String personId;
        public String tenantId;
        public long authEpoch;
        public List<PersonaDto> personas = new ArrayList<>();
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static final class RedeemTicketResponse {
        public String personId;
        public String tenantId;
        public long authEpoch;
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    private static final class ErrorEnvelope {
        public String code;
        public String message;
    }

    private final String baseUrl;
    private final String internalToken;
    private final HttpClient http;
    private final Duration timeout;

    public SasuBrokerClient(String baseUrl, String internalToken, Duration timeout) {
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        this.internalToken = internalToken;
        this.timeout = timeout;
        this.http = HttpClient.newBuilder().connectTimeout(timeout).build();
    }

    public UserDto findByLogin(String login) {
        UserEnvelope response = post(
            "/internal/keycloak/users/lookup",
            new LoginRequest(login),
            UserEnvelope.class
        );
        return response.user;
    }

    public UserDto getUser(String personId) {
        UserEnvelope response = get(
            "/internal/keycloak/users/" + path(personId),
            UserEnvelope.class
        );
        return response.user;
    }

    public List<PersonaDto> personas(String personId) {
        PersonasEnvelope response = get(
            "/internal/keycloak/users/" + path(personId) + "/personas",
            PersonasEnvelope.class
        );
        return response.personas;
    }

    public VerifyResponse verifyPassword(String personId, String password) {
        return post(
            "/internal/keycloak/credentials/verify",
            new VerifyRequest(personId, password),
            VerifyResponse.class
        );
    }

    public ClaimResponse claim(String phone, String claimCode, String password) {
        ClaimRequest request = new ClaimRequest();
        request.phone = phone;
        request.claimCode = claimCode;
        request.password = password;
        return post("/internal/keycloak/claim", request, ClaimResponse.class);
    }

    public RedeemTicketResponse redeemLoginTicket(String ticket) {
        return post(
            "/internal/keycloak/login-tickets/redeem",
            new RedeemTicketRequest(ticket),
            RedeemTicketResponse.class
        );
    }

    public ResolveResponse resolve(String personId, String personaId, String studentId) {
        ResolveRequest request = new ResolveRequest();
        request.personId = personId;
        request.personaId = personaId;
        request.studentId = studentId;
        return post("/internal/keycloak/personas/resolve", request, ResolveResponse.class);
    }

    public List<ChildDto> children(String personId, String personaId, String currentStudentId) {
        String query = "?personId=" + query(personId);
        if (currentStudentId != null && !currentStudentId.isBlank()) {
            query += "&currentStudentId=" + query(currentStudentId);
        }
        ChildrenEnvelope response = get(
            "/internal/keycloak/personas/" + path(personaId) + "/children" + query,
            ChildrenEnvelope.class
        );
        return response.children;
    }

    private <T> T get(String path, Class<T> responseType) {
        HttpRequest request = baseRequest(path)
            .GET()
            .build();
        return send(request, responseType);
    }

    private <T> T post(String path, Object body, Class<T> responseType) {
        try {
            HttpRequest request = baseRequest(path)
                .header("content-type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(
                    JsonSerialization.writeValueAsString(body),
                    StandardCharsets.UTF_8
                ))
                .build();
            return send(request, responseType);
        } catch (IOException e) {
            throw new BrokerApiException(503, "BROKER_UNAVAILABLE", "broker request encoding failed");
        }
    }

    private HttpRequest.Builder baseRequest(String path) {
        return HttpRequest.newBuilder()
            .uri(URI.create(baseUrl + path))
            .timeout(timeout)
            .header("x-sasu-internal-token", internalToken)
            .header("accept", "application/json");
    }

    private <T> T send(HttpRequest request, Class<T> responseType) {
        try {
            HttpResponse<String> response = http.send(
                request,
                HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)
            );
            if (response.statusCode() < 200 || response.statusCode() >= 300) {
                throw error(response);
            }
            return JsonSerialization.readValue(response.body(), responseType);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new BrokerApiException(503, "BROKER_UNAVAILABLE", "broker request interrupted");
        } catch (IOException e) {
            throw new BrokerApiException(
                503,
                "BROKER_UNAVAILABLE",
                "broker request failed: " + e.getMessage()
            );
        }
    }

    private BrokerApiException error(HttpResponse<String> response) {
        String code = "HTTP_" + response.statusCode();
        String message = "broker request rejected";
        try {
            ErrorEnvelope body = JsonSerialization.readValue(response.body(), ErrorEnvelope.class);
            if (body.code != null && !body.code.isBlank()) {
                code = body.code;
            }
            if (body.message != null && !body.message.isBlank()) {
                message = body.message;
            }
        } catch (IOException ignored) {
            // The status code remains authoritative if the error body is not JSON.
        }
        return new BrokerApiException(response.statusCode(), code, message);
    }

    private static String path(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String query(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private static final class LoginRequest {
        public String login;

        private LoginRequest(String login) {
            this.login = login;
        }
    }

    private static final class VerifyRequest {
        public String personId;
        public String password;

        private VerifyRequest(String personId, String password) {
            this.personId = personId;
            this.password = password;
        }
    }

    private static final class ResolveRequest {
        public String personId;
        public String personaId;
        public String studentId;
    }

    private static final class RedeemTicketRequest {
        public String ticket;

        private RedeemTicketRequest(String ticket) {
            this.ticket = ticket;
        }
    }
}
