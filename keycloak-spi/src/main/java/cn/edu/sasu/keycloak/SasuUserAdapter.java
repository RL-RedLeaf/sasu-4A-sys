package cn.edu.sasu.keycloak;

import org.keycloak.component.ComponentModel;
import org.keycloak.credential.UserCredentialManager;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.RoleModel;
import org.keycloak.models.SubjectCredentialManager;
import org.keycloak.models.UserModel;
import org.keycloak.storage.StorageId;
import org.keycloak.storage.adapter.AbstractUserAdapter;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

/**
 * Read-only Keycloak user view backed by the broker's person record.
 *
 * <p>Keycloak's federated storage id remains the provider id; the token
 * subject is set to {@code person_id} by SasuClaimsMapper. The username is the
 * person id so a federated user is stable even when a phone number changes.</p>
 */
public final class SasuUserAdapter extends AbstractUserAdapter {

    private final SasuBrokerClient.UserDto person;

    public SasuUserAdapter(
        KeycloakSession session,
        RealmModel realm,
        ComponentModel storageProviderModel,
        SasuBrokerClient.UserDto person
    ) {
        super(session, realm, storageProviderModel);
        this.person = person;
    }

    public String getPersonId() {
        return person.personId;
    }

    @Override
    public SubjectCredentialManager credentialManager() {
        return new UserCredentialManager(session, realm, this);
    }

    public String getTenantId() {
        return person.tenantId;
    }

    public long getAuthEpoch() {
        return person.authEpoch;
    }

    public List<SasuBrokerClient.PersonaDto> getPersonas() {
        return person.personas == null ? List.of() : person.personas;
    }

    @Override
    public String getUsername() {
        return person.personId;
    }

    @Override
    public String getFirstName() {
        return "";
    }

    @Override
    public String getLastName() {
        return "";
    }

    @Override
    public String getEmail() {
        return null;
    }

    @Override
    public boolean isEnabled() {
        return person.enabled;
    }

    @Override
    public Map<String, List<String>> getAttributes() {
        Map<String, List<String>> attributes = new HashMap<>();
        attributes.put(UserModel.USERNAME, List.of(person.personId));
        attributes.put("person_id", List.of(person.personId));
        attributes.put("tenant_id", List.of(person.tenantId));
        attributes.put("auth_epoch", List.of(Long.toString(person.authEpoch)));
        return attributes;
    }

    @Override
    public Stream<String> getAttributeStream(String name) {
        return getAttributes().getOrDefault(name, List.of()).stream();
    }

    @Override
    public String getFirstAttribute(String name) {
        List<String> values = getAttributes().get(name);
        return values == null || values.isEmpty() ? null : values.get(0);
    }

    @Override
    public String getId() {
        // Federated users need the provider-qualified storage id for cache and
        // lookup consistency. The public OIDC subject is overridden by the
        // SasuClaimsMapper, not by changing this storage identity.
        return new StorageId(storageProviderModel.getId(), person.personId).getId();
    }

    @Override
    public void grantRole(RoleModel role) {
        throw new ReadOnlyStorageException();
    }

    @Override
    public void deleteRoleMapping(RoleModel role) {
        throw new ReadOnlyStorageException();
    }

    public static final class ReadOnlyStorageException extends RuntimeException {
        public ReadOnlyStorageException() {
            super("SASU federated user storage is read-only");
        }
    }
}
