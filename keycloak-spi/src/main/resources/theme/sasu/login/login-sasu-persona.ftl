<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
  <#if section = "form">
    <form id="kc-sasu-persona-form" action="${url.loginAction}" method="post">
      <h1>选择登录身份</h1>
      <p>同一个人可以同时是教师和家长。本次会话只使用一个身份。</p>
      <#list personas as persona>
        <label>
          <input type="radio" name="personaId" value="${persona.personaId}" required>
          ${persona.displayLabel}
        </label>
      </#list>
      <input type="hidden" name="studentId" value="">
      <button type="submit" name="login">继续</button>
    </form>
  </#if>
</@layout.registrationLayout>
