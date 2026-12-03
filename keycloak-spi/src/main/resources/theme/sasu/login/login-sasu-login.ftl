<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=true; section>
  <#if section = "form">
    <form id="kc-sasu-login-form" action="${url.loginAction}" method="post">
      <h1>登录 SASU 统一身份认证</h1>
      <p>首次登录：输入手机号（或学校发的登录名）、认领码，并设置自己的密码。<br>
         已有密码：认领码留空，直接输入密码。</p>

      <label for="username">手机号 / 登录名</label>
      <input id="username" name="username" type="text" value="${username!''}"
             autocomplete="username" required autofocus>

      <label for="password">密码</label>
      <input id="password" name="password" type="password"
             autocomplete="current-password" required>

      <label for="claimCode">认领码（仅首次登录）</label>
      <input id="claimCode" name="claimCode" type="text"
             autocomplete="one-time-code" inputmode="text">

      <label for="confirmPassword">确认密码（仅首次登录）</label>
      <input id="confirmPassword" name="confirmPassword" type="password"
             autocomplete="new-password">

      <button type="submit" name="login">登录 / 激活</button>
    </form>
  </#if>
</@layout.registrationLayout>
