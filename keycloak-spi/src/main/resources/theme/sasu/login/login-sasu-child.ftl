<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
  <#if section = "form">
    <form id="kc-sasu-child-form" action="${url.loginAction}" method="post">
      <h1>选择当前查看的孩子</h1>
      <p>切换孩子不会改变账号或身份，只会改变本次会话的 current_student_id。</p>
      <#list children as child>
        <label>
          <input type="radio" name="studentId" value="${child.studentId}" required>
          ${child.displayName}<#if child.classLabel??>（${child.classLabel}）</#if>
        </label>
      </#list>
      <input type="hidden" name="personaId" value="${personaId}">
      <button type="submit" name="login">进入</button>
    </form>
  </#if>
</@layout.registrationLayout>
