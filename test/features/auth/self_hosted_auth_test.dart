/// 自建代理模式本地会话与静态 Bearer 注入单测。
library;

import 'package:echo_loop/features/auth/providers/auth_providers.dart';
import 'package:echo_loop/features/auth/supabase_startup_gate.dart';
import 'package:echo_loop/services/backend_dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('自建代理模式鉴权', () {
    test('配置 selfHostedApiTokenProvider 时返回本地会话且认证为 true', () async {
      final container = ProviderContainer(
        overrides: [
          selfHostedApiTokenProvider.overrideWithValue('  my-proxy-secret  '),
          supabaseAuthConfiguredProvider.overrideWith((ref) async => false),
        ],
      );
      addTearDown(container.dispose);

      // Riverpod 3 会暂停无监听者的 StreamProvider，需先挂监听再等待首个事件。
      container.listen(supabaseSessionProvider, (previous, next) {});
      final session = await container.read(supabaseSessionProvider.future);
      expect(session, isNotNull);
      expect(session!.accessToken, 'my-proxy-secret');
      expect(session.user.id, 'self-hosted-user');
      expect(container.read(isAuthenticatedProvider), isTrue);
      expect(container.read(supabaseTokenCoordinatorProvider), isNull);
      expect(container.read(selfHostedProxyModeProvider), isTrue);
    });

    test('空白令牌不触发自建代理会话，保持匿名回退', () async {
      final container = ProviderContainer(
        overrides: [
          selfHostedApiTokenProvider.overrideWithValue('   '),
          supabaseAuthConfiguredProvider.overrideWith((ref) async => false),
        ],
      );
      addTearDown(container.dispose);

      container.listen(supabaseSessionProvider, (previous, next) {});
      final session = await container.read(supabaseSessionProvider.future);
      expect(session, isNull);
      expect(container.read(isAuthenticatedProvider), isFalse);
      expect(container.read(selfHostedProxyModeProvider), isFalse);
    });

    test('createAuthenticatedBackendDio 在无 coordinator 时注入静态 Bearer', () {
      final dio = createAuthenticatedBackendDio(
        tokenCoordinator: null,
        staticAccessToken: '  custom-token  ',
        baseUrl: 'https://proxy.example.com',
      );
      addTearDown(dio.close);

      expect(dio.options.headers['Authorization'], 'Bearer custom-token');
    });

    test('createAuthenticatedBackendDio 空白静态令牌不写入 Authorization 头', () {
      final dio = createAuthenticatedBackendDio(
        tokenCoordinator: null,
        staticAccessToken: '   ',
        baseUrl: 'https://proxy.example.com',
      );
      addTearDown(dio.close);

      expect(dio.options.headers.containsKey('Authorization'), isFalse);
    });
  });
}
