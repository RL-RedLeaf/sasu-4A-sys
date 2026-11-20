package cn.edu.sasu.keycloak;

import org.keycloak.component.ComponentModel;
import org.keycloak.credential.CredentialInput;
import org.keycloak.credential.CredentialInputUpdater;
import org.keycloak.credential.CredentialInputValidator;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.credential.PasswordCredentialModel;
import org.keycloak.storage.ReadOnlyException;
import org.keycloak.storage.StorageId;
import org.keycloak.storage.UserStorageProvider;
import org.keycloak.storage.user.UserQueryProvider;
import org.keycloak.storage.user.UserLookupProvider;

import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;

/**
 * UserStorageProvider boundary:
 *
 * <p>Keycloak owns authentication sessions and token issuance. This provider
 * only exposes the directory and validates the password against broker. It
 * deliberately has no token, cookie or session implementation.</p>
 */
public final class SasuUserStorageProvider
    implements UserStorageProvider, UserLookupProvider, UserQueryProvider,
    CredentialInputValidator, CredentialInputUpdater {

    private final KeycloakSession session;
    private final ComponentModel model;
    private final SasuBrokerClient client;

    public SasuUserStorageProvider(
        KeycloakSession session,
        ComponentModel model,
        SasuBrokerClient client
    ) {
        this.session = session;
        this.model = model;
        this.client = client;
    }

    @Override
    public UserModel getUserByUsername(RealmModel realm, String username) {
        try {
            SasuBrokerClient.UserDto person = client.findByLogin(username);
            return person == null ? null : new SasuUserAdapter(session, realm, model, person);
        } catch (SasuBrokerClient.BrokerApiException e) {
            return null;
        }
    }

    @Override
    public UserModel getUserById(RealmModel realm, String id) {
        String personId = id;
        try {
            personId = new StorageId(id).getExternalId();
        } catch (IllegalArgumentException ignored) {
            // Local callers may pass a raw person_id; both forms are accepted.
        }
        try {
            SasuBrokerClient.UserDto person = client.getUser(personId);
            return person == null ? null : new SasuUserAdapter(session, realm, model, person);
        } catch (SasuBrokerClient.BrokerApiException e) {
            return null;
        }
    }

    @Override
    public UserModel getUserByEmail(RealmModel realm, String email) {
        return null;
    }

    /**
     * Admin REST 的 exact username 查询会走 UserQueryProvider，而不是
     * UserLookupProvider。这里只支持 person_id 精确查询，避免把外部目录
     * 变成可枚举的通讯录；其他搜索条件一律返回空。
     */
    @Override
    public Stream<UserModel> searchForUserStream(
        RealmModel realm,
        Map<String, String> params,
        Integer firstResult,
        Integer maxResults
    ) {
        if (params == null) return Stream.empty();
        String username = params.get(UserModel.USERNAME);
        if (username == null || username.isBlank()) return Stream.empty();
        if (!Boolean.parseBoolean(params.getOrDefault(UserModel.EXACT, "false"))) {
            return Stream.empty();
        }
        UserModel user = getUserByUsername(realm, username);
        return user == null ? Stream.empty() : Stream.of(user);
    }

    @Override
    public Stream<UserModel> getGroupMembersStream(
        RealmModel realm,
        org.keycloak.models.GroupModel group,
        Integer firstResult,
        Integer maxResults
    ) {
        return Stream.empty();
    }

    @Override
    public Stream<UserModel> searchForUserByUserAttributeStream(
        RealmModel realm,
        String attrName,
        String attrValue
    ) {
        return Stream.empty();
    }

    @Override
    public boolean supportsCredentialType(String credentialType) {
        return PasswordCredentialModel.TYPE.equals(credentialType);
    }

    @Override
    public boolean isConfiguredFor(RealmModel realm, UserModel user, String credentialType) {
        return supportsCredentialType(credentialType);
    }

    @Override
    public boolean isValid(RealmModel realm, UserModel user, CredentialInput input) {
        if (!supportsCredentialType(input.getType())) {
            return false;
        }
        if (!(user instanceof SasuUserAdapter federatedUser)) {
            return false;
        }
        String password = input.getChallengeResponse();
        if (password == null || password.isEmpty()) {
            return false;
        }
        return client.verifyPassword(federatedUser.getPersonId(), password).valid;
    }

    @Override
    public boolean updateCredential(RealmModel realm, UserModel user, CredentialInput input) {
        throw new ReadOnlyException("SASU credentials are updated through the claim flow");
    }

    @Override
    public void disableCredentialType(RealmModel realm, UserModel user, String credentialType) {
        throw new ReadOnlyException("SASU credentials are updated through the claim flow");
    }

    @Override
    public Stream<String> getDisableableCredentialTypesStream(
        RealmModel realm,
        UserModel user
    ) {
        return Stream.empty();
    }

    @Override
    public void close() {
        // No pooled resources owned by this provider.
    }
}
