import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'core/api_client.dart';
import 'core/storage.dart';
import 'core/theme.dart';
import 'screens/connect_screen.dart';
import 'screens/home_screen.dart';
import 'state/app_controller.dart';
import 'state/chat_controller.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final storage = await AppStorage.create();
  final api = RiSriApiClient();
  final appCtrl = AppController(storage: storage, api: api);
  final chatCtrl = ChatController(api: api, storage: storage);

  appCtrl.onSignedInCallback = () {
    chatCtrl.initAfterLogin();
  };
  appCtrl.onSignedOutCallback = () {
    chatCtrl.resetAll();
  };

  await appCtrl.init();

  runApp(
    MultiProvider(
      providers: [
        ChangeNotifierProvider.value(value: appCtrl),
        ChangeNotifierProvider.value(value: chatCtrl),
      ],
      child: const RiSriGptApp(),
    ),
  );
}

class RiSriGptApp extends StatelessWidget {
  const RiSriGptApp({super.key});

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppController>();
    return MaterialApp(
      title: 'RiSriGPT',
      debugShowCheckedModeBanner: false,
      theme: AppTheme.build(Brightness.light),
      darkTheme: AppTheme.build(Brightness.dark),
      themeMode: app.themeMode,
      home: !app.initialized
          ? const Scaffold(body: Center(child: CircularProgressIndicator()))
          : (app.isAuthenticated ? const HomeScreen() : const ConnectScreen()),
    );
  }
}
